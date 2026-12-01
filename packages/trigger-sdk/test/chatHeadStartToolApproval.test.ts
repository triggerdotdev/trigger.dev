// Import the test harness FIRST: it installs the resource catalog so the
// `chat.agent()` calls below register their task functions.
import { mockChatAgent } from "../src/v3/test/index.js";

import type { LanguageModelV3StreamPart, SharedV3ProviderMetadata } from "@ai-sdk/provider";
import { apiClientManager } from "@trigger.dev/core/v3";
import {
  generateText as aiGenerateText,
  lastAssistantMessageIsCompleteWithApprovalResponses,
  type ModelMessage,
  readUIMessageStream,
  simulateReadableStream,
  stepCountIs,
  streamText as aiStreamText,
  tool,
  ToolLoopAgent,
  type ToolSet,
  type UIMessage,
  type UIMessageChunk,
} from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { chat } from "../src/v3/ai.js";
import { slimSubmitMessageForWire } from "../src/v3/ai-shared.js";
import { chat as chatServer } from "../src/v3/chat-server.js";
import {
  handoverApprovalState,
  heldApprovalChunks,
  readHandoverApprovals,
} from "../src/v3/handover-approval.js";

// A Head Start first turn whose route step ends on tool calls hands those calls to the agent. A
// tool that needs approval must not run until the user approved it. When the route's own step 1
// asked (the schema shared with the route declares `needsApproval`), the agent holds the step and
// ends the turn awaiting the user. When only the agent's tool needs approval, the agent decides
// before any tool runs and holds and asks the same way; the AI SDK then runs the approved calls
// on the next turn. The route is the real `chat.headStart` handler, unchanged.

const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

const AI_SDK_7 = process.env.AI_SDK_MAJOR === "7";

const DELETE_INPUT = { path: "/workspace/important.txt" };

type ProviderMeta = SharedV3ProviderMetadata;

/** The name of the error a bound `streamText` throws when it replays a step that already ran. */
const REPLAY_ERROR = "HandoverStepReplayError";

type RouteCall = {
  id: string;
  name: string;
  input: unknown;
  /** What the provider attached to the call (for example a thought signature). */
  providerMetadata?: ProviderMeta;
};

const DELETE_CALL: RouteCall = { id: "call_headstart", name: "deleteFile", input: DELETE_INPUT };
const LOOKUP_CALL: RouteCall = { id: "call_lookup", name: "lookup", input: { q: "notes" } };

function toolCallsStep(
  calls: RouteCall[],
  text?: string,
  textMetadata?: ProviderMeta
): LanguageModelV3StreamPart[] {
  return [
    ...(text
      ? ([
          {
            type: "text-start",
            id: "rt",
            ...(textMetadata ? { providerMetadata: textMetadata } : {}),
          },
          { type: "text-delta", id: "rt", delta: text },
          { type: "text-end", id: "rt" },
        ] as LanguageModelV3StreamPart[])
      : []),
    ...calls.map((c): LanguageModelV3StreamPart => ({
      type: "tool-call",
      toolCallId: c.id,
      toolName: c.name,
      input: JSON.stringify(c.input),
      ...(c.providerMetadata ? { providerMetadata: c.providerMetadata } : {}),
    })),
    { type: "finish", finishReason: { unified: "tool-calls", raw: "tool-calls" }, usage: USAGE },
  ];
}

function textStep(text: string): LanguageModelV3StreamPart[] {
  return [
    { type: "text-start", id: "t" },
    { type: "text-delta", id: "t", delta: text },
    { type: "text-end", id: "t" },
    { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: USAGE },
  ];
}

const deleteFileSchema = (gate?: unknown) => ({
  description: "Delete a file.",
  inputSchema: z.object({ path: z.string() }),
  ...(gate === undefined ? {} : { needsApproval: gate as never }),
});

const lookupSchema = {
  description: "Look something up.",
  inputSchema: z.object({ q: z.string() }),
};

type AgentOptions = {
  firstStepCalls?: RouteCall[];
  /** Declared on the schema shared with the route (spread into the agent's tool). */
  schemaGate?: unknown;
  /** Declared only on the agent's tool, not on the schema the route has. */
  agentGate?: unknown;
  /** Declared only on the agent's `lookup` tool. */
  lookupGate?: unknown;
  /** AI SDK 7's `toolApproval` option on the agent's `streamText` call. */
  toolApproval?: unknown;
  /** Where the agent's tools are given: the `streamText` call, or `chat.agent({ tools })`. */
  toolsVia?: "streamText" | "option";
  /** Leave the delete tool off the agent's tool set. */
  omitDelete?: boolean;
  /** Make `lookup` return an async iterable from a plain function (two values, the last is final). */
  streamingLookup?: boolean;
  /** The agent's `deleteFile` input schema, when it differs from the shared one. */
  deleteInput?: z.ZodTypeAny;
  /** AI SDK 7's `experimental_toolApprovalSecret` on the agent's `streamText` call. */
  approvalSecret?: string;
  /** The history the app loads for a run that starts after the held turn (`hydrateMessages`). */
  history?: UIMessage[];
  /** Make `run` catch whatever the bound `streamText` throws, and return nothing. */
  swallowHold?: boolean;
  /** With `swallowHold`: `run` answers with another stream from a model of its own instead. */
  fallbackAfterHold?: boolean;
  /** Pass the conversation to `streamText` as `prompt` instead of `messages`. */
  promptForm?: boolean;
  /**
   * A context only the bound `streamText` call knows: `experimental_context` on AI SDK 6,
   * `toolsContext.deleteFile` on AI SDK 7. Never on `chat.agent({ tools })`.
   */
  boundContext?: unknown;
  /** Give the agent's `deleteFile` a `contextSchema` (AI SDK 7 validates a context against it). */
  contextSchema?: boolean;
  /**
   * The tool set `run` gives `streamText` instead of the agent's own (the tools contract: a call
   * site that names `tools` replaces the agent's set). Gets the list the executed calls go to.
   */
  runTools?: (deleteCalls: unknown[]) => ToolSet;
  /**
   * `prepareMessages` puts a marker message first, so the conversation `run` hands the AI SDK
   * differs from the one the agent held when it spliced the handed-over step.
   */
  prepareMarker?: string;
  /**
   * `run` calls `ai`'s own `streamText`, `generateText` or a `ToolLoopAgent` with the agent's
   * tools, not the `streamText` it receives (the shape `docs/ai-chat/backend.mdx` documents), and
   * with `boundContext` as its context.
   */
  rawAi?: "streamText" | "generateText" | "toolLoopAgent";
  /**
   * `run` calls `ai`'s own `streamText` with `chat.toStreamTextOptions({ tools })` spread into it
   * (what `docs/ai-chat/backend.mdx` shows), the tools given nowhere else.
   */
  viaToStreamTextOptions?: Record<string, never>;
  /**
   * After the first bound call (with ungated tools), `run` makes a second one with a tool set of its
   * own: gated, over the original messages (`bound`); ungated, over the original messages
   * (`bound-ungated`); or gated, over the original messages plus what the first call produced
   * (`bound-with-results`); or gated, over the original messages whose trailing tool message
   * also holds a result for the step's `deleteFile` call (`bound-resolved`) or for its `lookup` call
   * only (`bound-partly-resolved`).
   */
  secondDecision?:
    | "bound"
    | "bound-ungated"
    | "bound-with-results"
    | "bound-resolved"
    | "bound-partly-resolved";
  /**
   * Before `run`'s real call, a call that does not run the handed-over step: the bound `streamText`
   * with a `prompt` and no tools (a chat title), the bound `streamText` with the conversation but a
   * narrowed tool set (only `lookup`), or with messages that end on another step's approval (a
   * different call id, as a sub-agent's might).
   */
  preludeCall?: "prompt" | "narrowed" | "foreign" | "schema-only";
  /**
   * A mixed step run in two bound calls over the original messages: the first has an executor for
   * `lookup` (A) and only a schema for `deleteFile` (B), so the AI SDK runs A and skips B; the
   * second has a tool set of its own with B (`b-gated`) or A (`a-gated`) needing approval.
   */
  partialThenGated?: "b-gated" | "a-gated";
  /** AI SDK 7: the `toolApproval` the first call of `partialThenGated` passes. */
  partialFirstApproval?: unknown;
};

/**
 * The agent's full tool set, the way the Head Start guide splits it: the schema plus the heavy
 * `execute`. `deleteFile` is gated the way the human-in-the-loop guide says to (`needsApproval`
 * next to `execute`).
 */
function buildAgent(id: string, opts: AgentOptions = {}) {
  const uiMessages: UIMessage[][] = [];
  const deleteCalls: unknown[] = [];
  const lookupCalls: unknown[] = [];
  let modelCalls = 0;
  let swallowed = 0;
  const secondErrors: string[] = [];
  const secondStreams: string[][] = [];
  const secondExecuted: unknown[] = [];
  const prompts: Array<Array<{ role: string; content: unknown }>> = [];
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      prompts.push(options.prompt as never);
      const n = modelCalls++;
      const chunks =
        opts.firstStepCalls && n === 0 ? toolCallsStep(opts.firstStepCalls) : textStep("Done.");
      return { stream: simulateReadableStream({ chunks }) };
    },
  });
  const chatTools = {
    ...(opts.omitDelete
      ? {}
      : {
          deleteFile: tool({
            ...deleteFileSchema(opts.schemaGate),
            ...(opts.deleteInput === undefined ? {} : { inputSchema: opts.deleteInput }),
            ...(opts.agentGate === undefined ? {} : { needsApproval: opts.agentGate as never }),
            ...(opts.contextSchema ? { contextSchema: z.object({}).passthrough() } : {}),
            execute: async (input) => {
              deleteCalls.push(input);
              return { deleted: true };
            },
          }),
        }),
    lookup: tool({
      ...lookupSchema,
      ...(opts.lookupGate === undefined ? {} : { needsApproval: opts.lookupGate as never }),
      execute: opts.streamingLookup
        ? (((input: unknown) => {
            lookupCalls.push(input);
            // Not an async generator function, but streams: the AI SDK recognises the iterable.
            return {
              async *[Symbol.asyncIterator]() {
                yield { found: "searching" };
                yield { found: true };
              },
            };
          }) as never)
        : async (input) => {
            lookupCalls.push(input);
            return { found: true };
          },
    }),
  };
  // A tool set of its own: a sub-agent's, say. Its executor counts its own runs.
  const secondTool = (gate?: boolean) => ({
    deleteFile: tool({
      ...deleteFileSchema(gate),
      execute: async (input) => {
        secondExecuted.push(input);
        return { deleted: "elsewhere" };
      },
    }),
  });
  const viaOption = opts.toolsVia === "option";
  const agent = chat.agent({
    id,
    ...(viaOption ? { tools: chatTools as never } : {}),
    ...(opts.history ? { hydrateMessages: async () => opts.history as UIMessage[] } : {}),
    ...(opts.prepareMarker === undefined
      ? {}
      : {
          prepareMessages: ({ messages }: { messages: ModelMessage[] }) => [
            { role: "user" as const, content: opts.prepareMarker as string },
            ...messages,
          ],
        }),
    onTurnComplete: async ({ uiMessages: ui }) => {
      uiMessages.push(ui as UIMessage[]);
    },
    run: async ({ messages, signal, streamText }) => {
      if (opts.partialThenGated) {
        const first = streamText({
          model: new MockLanguageModelV3({
            doStream: async () => ({
              stream: simulateReadableStream({ chunks: textStep("Part") }),
            }),
          }),
          messages,
          tools: { lookup: chatTools.lookup, deleteFile: tool(deleteFileSchema() as never) },
          abortSignal: signal,
          ...(opts.partialFirstApproval === undefined
            ? {}
            : { toolApproval: opts.partialFirstApproval as never }),
        } as never);
        try {
          await first.text;
        } catch {
          // The AI SDK has no executor for B: whatever it does with it is not under test.
        }
        const gatedA = opts.partialThenGated === "a-gated";
        try {
          streamText({
            model,
            messages,
            tools: {
              lookup: tool({
                ...lookupSchema,
                ...(gatedA ? { needsApproval: true } : {}),
                execute: async (input) => {
                  secondExecuted.push(input);
                  return { found: "elsewhere" };
                },
              }),
              deleteFile: secondTool(gatedA ? undefined : true).deleteFile,
            },
            abortSignal: signal,
          } as never);
        } catch (error) {
          secondErrors.push((error as Error).name);
        }
        return first;
      }
      if (opts.preludeCall === "prompt") {
        const title = streamText({
          model: new MockLanguageModelV3({
            doStream: async () => ({
              stream: simulateReadableStream({ chunks: textStep("Title") }),
            }),
          }),
          prompt: "Title this chat",
          abortSignal: signal,
        } as never);
        await title.text;
      } else if (opts.preludeCall === "narrowed") {
        const narrowed = streamText({
          model: new MockLanguageModelV3({
            doStream: async () => ({
              stream: simulateReadableStream({ chunks: textStep("Narrow") }),
            }),
          }),
          messages,
          tools: { lookup: chatTools.lookup },
          abortSignal: signal,
        } as never);
        try {
          await narrowed.text;
        } catch {
          // The AI SDK has no tool for the approved call: whatever it does is not under test.
        }
      } else if (opts.preludeCall === "schema-only") {
        // Tools that cover the step but cannot run it: schemas only, no `execute`.
        const schemaOnly = streamText({
          model: new MockLanguageModelV3({
            doStream: async () => ({
              stream: simulateReadableStream({ chunks: textStep("Schema") }),
            }),
          }),
          messages,
          tools: {
            deleteFile: tool(deleteFileSchema() as never),
            lookup: tool({ ...lookupSchema }),
          },
          abortSignal: signal,
        } as never);
        try {
          await schemaOnly.text;
        } catch {
          // Whatever the AI SDK does with an approved call it cannot execute is not under test.
        }
      } else if (opts.preludeCall === "foreign") {
        const other = streamText({
          model: new MockLanguageModelV3({
            doStream: async () => ({
              stream: simulateReadableStream({ chunks: textStep("Other") }),
            }),
          }),
          messages: [
            { role: "user", content: "other" },
            {
              role: "assistant",
              content: [
                { type: "tool-call", toolCallId: "call_foreign", toolName: "lookup", input: {} },
                {
                  type: "tool-approval-request",
                  approvalId: "handover-approval-foreign",
                  toolCallId: "call_foreign",
                },
              ],
            },
            {
              role: "tool",
              content: [
                {
                  type: "tool-approval-response",
                  approvalId: "handover-approval-foreign",
                  approved: true,
                },
              ],
            },
          ],
          tools: { lookup: tool({ ...lookupSchema, execute: async () => ({}) }) },
          abortSignal: signal,
        } as never);
        try {
          await other.text;
        } catch {
          // Whatever the AI SDK does with the foreign step is not under test.
        }
      }
      if (opts.viaToStreamTextOptions) {
        return aiStreamText({
          ...chat.toStreamTextOptions({ tools: chatTools as never }),
          model,
          messages,
          stopWhen: stepCountIs(10),
          abortSignal: signal,
        } as never);
      }
      if (opts.rawAi) {
        const base = {
          model,
          system: "You are a helpful assistant.",
          tools: chatTools,
          stopWhen: stepCountIs(10),
          abortSignal: signal,
          ...(opts.boundContext === undefined
            ? {}
            : AI_SDK_7
              ? { toolsContext: { deleteFile: opts.boundContext } }
              : { experimental_context: opts.boundContext }),
        };
        if (opts.rawAi === "streamText") return aiStreamText({ ...base, messages } as never);
        if (opts.rawAi === "generateText") {
          return (await aiGenerateText({ ...base, messages } as never)) as never;
        }
        const { abortSignal: _signal, ...settings } = base;
        return new ToolLoopAgent(settings as never).stream({ messages } as never) as never;
      }
      const call = () =>
        streamText({
          model,
          system: "You are a helpful assistant.",
          ...(opts.promptForm ? { prompt: messages } : { messages }),
          ...(opts.runTools
            ? { tools: opts.runTools(deleteCalls) }
            : viaOption
              ? {}
              : { tools: chatTools }),
          ...(opts.boundContext === undefined
            ? {}
            : AI_SDK_7
              ? { toolsContext: { deleteFile: opts.boundContext } }
              : { experimental_context: opts.boundContext }),
          stopWhen: stepCountIs(10),
          abortSignal: signal,
          ...(opts.toolApproval === undefined ? {} : { toolApproval: opts.toolApproval as never }),
          ...(opts.approvalSecret === undefined
            ? {}
            : { experimental_toolApprovalSecret: opts.approvalSecret }),
        } as never);
      if (opts.secondDecision) {
        const first = call();
        let produced: ModelMessage[] = [];
        if (opts.secondDecision === "bound-with-results") {
          await first.text;
          produced = (await first.response).messages;
        }
        const resolve = (toolCallId: string, toolName: string): ModelMessage[] => {
          const tail = messages.at(-1) as { content: unknown[] };
          return [
            ...messages.slice(0, -1),
            {
              role: "tool",
              content: [
                ...tail.content,
                {
                  type: "tool-result",
                  toolCallId,
                  toolName,
                  output: { type: "json", value: { done: true } },
                },
              ],
            } as ModelMessage,
          ];
        };
        const secondMessages =
          opts.secondDecision === "bound-resolved"
            ? resolve(DELETE_CALL.id, "deleteFile")
            : opts.secondDecision === "bound-partly-resolved"
              ? resolve(LOOKUP_CALL.id, "lookup")
              : [...messages, ...produced];
        try {
          const second = streamText({
            model,
            messages: secondMessages,
            tools: secondTool(opts.secondDecision !== "bound-ungated" ? true : undefined),
            abortSignal: signal,
          } as never);
          if (
            opts.secondDecision === "bound-with-results" ||
            opts.secondDecision === "bound-resolved"
          ) {
            // The second stream must start and complete, not only avoid a synchronous throw.
            const types: string[] = [];
            for await (const part of second.fullStream) types.push(part.type);
            secondStreams.push(types);
          }
        } catch (error) {
          secondErrors.push((error as Error).name);
        }
        return first;
      }
      if (!opts.swallowHold) return call();
      try {
        return call();
      } catch {
        swallowed++;
        if (!opts.fallbackAfterHold) return undefined;
        return aiStreamText({
          model: new MockLanguageModelV3({
            doStream: async () => ({
              stream: simulateReadableStream({ chunks: textStep("Fallback.") }),
            }),
          }),
          prompt: "fallback",
        } as never);
      }
    },
  });
  return {
    agent,
    deleteCalls,
    lookupCalls,
    uiMessages,
    modelCalls: () => modelCalls,
    /** The prompt of each model call the agent made. */
    prompts,
    swallowed: () => swallowed,
    /** The names of the errors the second bound call threw. */
    secondErrors: () => secondErrors,
    /** The part types of each second stream the run consumed. */
    secondStreams: () => secondStreams,
    /** The inputs the second tool set's own executor ran with. */
    secondExecuted: () => secondExecuted,
  };
}

const userMessage: UIMessage = {
  id: "u1",
  role: "user",
  parts: [{ type: "text", text: "please tidy up my workspace" }],
};

type Chunk = {
  type: string;
  toolCallId?: string;
  approvalId?: string;
  errorText?: string;
  messageId?: string;
  output?: unknown;
  preliminary?: boolean;
  inputSchemaInput?: unknown;
  signature?: string;
  /** AI SDK 7: the route's own `toolApproval` approved the call, so nobody was asked. */
  isAutomatic?: boolean;
};

type HandoverBody = {
  kind: string;
  partialAssistantMessage: unknown[];
  messageId?: string;
  isFinal: boolean;
};

/**
 * Runs the real `chat.headStart` route handler for the first message, with the platform API
 * answered at the HTTP boundary, and returns the step-1 SSE chunks the browser receives plus the
 * exact handover signal the route appends to `session.in`.
 */
async function runHeadStartRoute(opts: {
  chatId: string;
  routeTools: ToolSet;
  routeCalls?: RouteCall[];
  routeText?: string;
  routeTextMetadata?: ProviderMeta;
  routeToolApproval?: unknown;
  routeApprovalSecret?: string;
}): Promise<{ browserChunks: Chunk[]; handover: HandoverBody }> {
  const appended: string[] = [];
  global.fetch = vi.fn().mockImplementation(async (url: string | URL, init?: RequestInit) => {
    const urlStr = typeof url === "string" ? url : url.toString();
    const method = (init?.method ?? "GET").toUpperCase();
    if (/\/api\/v1\/sessions\/?$/.test(urlStr)) {
      return Response.json({
        id: "session_test",
        externalId: opts.chatId,
        type: "chat.agent",
        taskIdentifier: "test-agent",
        triggerConfig: {
          basePayload: { chatId: opts.chatId, trigger: "handover-prepare" },
          idleTimeoutInSeconds: 60,
        },
        currentRunId: "run_test",
        runId: "run_test",
        publicAccessToken: "session-access-token-placeholder",
        tags: [],
        metadata: null,
        closedAt: null,
        closedReason: null,
        expiresAt: null,
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
        isCached: false,
      });
    }
    if (/\/realtime\/v1\/sessions\/[^/]+\/in\/append$/.test(urlStr)) {
      appended.push(init?.body as string);
      return Response.json({ ok: true });
    }
    if (/\/realtime\/v1\/sessions\/[^/]+\/out$/.test(urlStr)) {
      // PUT: the step-1 tee's S2 init. No S2 here; the route drops the tee's failure by design,
      // which leaves the handover dispatch untouched. GET: the stitched response's subscribe to
      // the agent's step 2+, answered empty so the response closes.
      if (method === "PUT") return new Response("no s2 in this test", { status: 404 });
      return new Response(
        new ReadableStream({
          start(c) {
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } }
      );
    }
    throw new Error(`Unexpected URL: ${method} ${urlStr}`);
  });

  const handler = chatServer.headStart({
    agentId: "test-agent",
    run: async ({ streamText }) =>
      streamText({
        model: new MockLanguageModelV3({
          doStream: async () => ({
            stream: simulateReadableStream({
              chunks: toolCallsStep(
                opts.routeCalls ?? [DELETE_CALL],
                opts.routeText,
                opts.routeTextMetadata
              ),
            }),
          }),
        }),
        system: "You are a helpful assistant.",
        tools: opts.routeTools,
        ...(opts.routeToolApproval === undefined
          ? {}
          : { toolApproval: opts.routeToolApproval as never }),
        ...(opts.routeApprovalSecret === undefined
          ? {}
          : { experimental_toolApprovalSecret: opts.routeApprovalSecret }),
      } as never),
  });

  const res = await apiClientManager.runWithConfig(
    { baseURL: "https://api.test.invalid", secretKey: "test-key" },
    () =>
      handler(
        new Request("https://customer-app.example/api/chat", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            chatId: opts.chatId,
            trigger: "submit-message",
            headStartMessages: [userMessage],
          }),
        })
      )
  );
  const browserChunks = (await res.text())
    .split("\n\n")
    .filter((b) => b.startsWith("data: "))
    .map((b) => JSON.parse(b.slice(6)) as Chunk);

  const deadline = Date.now() + 10_000;
  let handover: HandoverBody | undefined;
  while (!handover && Date.now() < deadline) {
    handover = appended
      .map((b) => JSON.parse(b) as HandoverBody)
      .find((b) => b.kind === "handover");
    if (!handover) await new Promise((r) => setTimeout(r, 10));
  }
  if (!handover) throw new Error("the route never appended a handover signal");
  return { browserChunks, handover };
}

const routeSchemaTools = (
  calls: RouteCall[] = [DELETE_CALL],
  gate?: unknown,
  deleteInput: z.ZodTypeAny = z.object({ path: z.string() })
) =>
  Object.fromEntries(
    calls.map((c) => [
      c.name,
      c.name === "deleteFile"
        ? tool({ ...deleteFileSchema(gate), inputSchema: deleteInput } as never)
        : tool({ ...lookupSchema }),
    ])
  );

const outputsOf = (chunks: Chunk[], toolCallId: string) =>
  chunks
    .filter((c) => c.type === "tool-output-available" && c.toolCallId === toolCallId)
    .map((c) => ({ preliminary: c.preliminary === true, output: c.output }));

const approvalRequests = (chunks: Chunk[]) =>
  chunks.filter((c) => c.type === "tool-approval-request");
const errorChunks = (chunks: Chunk[]) => chunks.filter((c) => c.type === "error");
const toolErrors = (chunks: Chunk[]) => chunks.filter((c) => c.type === "tool-output-error");
const reportedErrors = (chunks: Chunk[]) =>
  [...toolErrors(chunks), ...errorChunks(chunks)].map((c) => c.errorText);

type SavedPart = {
  type: string;
  state?: string;
  toolCallId?: string;
  approval?: { id: string; approved?: boolean; signature?: string; inputSchemaInput?: unknown };
  output?: unknown;
  errorText?: string;
};
const toolPartsOf = (messages: UIMessage[] | undefined, type: string) =>
  (messages?.at(-1)?.parts ?? []).filter((p) => p.type === type) as SavedPart[];

describe("Head Start first turn and tool approval", () => {
  let originalFetch: typeof global.fetch;
  beforeEach(() => {
    originalFetch = global.fetch;
  });
  afterEach(() => {
    global.fetch = originalFetch;
  });

  /** Runs the route, then hands its partial to a fresh agent run. */
  async function handOver(
    name: string,
    setup: {
      routeTools: ToolSet;
      routeCalls?: RouteCall[];
      routeText?: string;
      routeTextMetadata?: ProviderMeta;
      routeToolApproval?: unknown;
      routeApprovalSecret?: string;
      agent?: AgentOptions;
    }
  ) {
    const chatId = `head-start-approval-${name}`;
    const { browserChunks, handover } = await runHeadStartRoute({
      chatId,
      routeTools: setup.routeTools,
      routeCalls: setup.routeCalls,
      routeText: setup.routeText,
      routeTextMetadata: setup.routeTextMetadata,
      routeToolApproval: setup.routeToolApproval,
      routeApprovalSecret: setup.routeApprovalSecret,
    });
    global.fetch = originalFetch;
    const built = buildAgent(`head-start-approval.${name}`, setup.agent);
    const harness = mockChatAgent(built.agent, {
      chatId,
      mode: "handover-prepare",
      headStartMessages: [userMessage],
    });
    const turn = await harness.sendHandover({
      partialAssistantMessage: handover.partialAssistantMessage,
      messageId: handover.messageId,
      isFinal: handover.isFinal,
    });
    return { ...built, harness, turn, handover, browserChunks };
  }

  const respond = (
    harness: Awaited<ReturnType<typeof handOver>>["harness"],
    messageId: string | undefined,
    request: Chunk,
    approved: boolean,
    toolName = "deleteFile"
  ) =>
    harness.sendMessage({
      id: messageId,
      role: "assistant",
      parts: [
        {
          type: `tool-${toolName}`,
          toolCallId: request.toolCallId,
          state: "approval-responded",
          approval: { id: request.approvalId, approved },
        },
      ],
    } as unknown as UIMessage);

  /**
   * The assistant message `useChat` holds once the route's step-1 stream and the agent's held turn
   * have both arrived: each stream folded onto the message the first one started, the way the
   * browser continues the last assistant message.
   */
  async function foldBrowserMessage(...groups: Chunk[][]): Promise<UIMessage> {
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

  /**
   * What the user's answers do to that message (`addToolApprovalResponse`), then what `useChat`
   * would do next: whether the documented auto-send predicate fires, and the slimmed message the
   * transport posts when it does.
   */
  function answerInBrowser(message: UIMessage, decisions: Record<string, boolean>) {
    const answered = {
      ...message,
      parts: message.parts.map((part) => {
        const p = part as { toolCallId?: string; state?: string; approval?: { id: string } };
        if (p.state !== "approval-requested" || !p.toolCallId || !(p.toolCallId in decisions)) {
          return part;
        }
        return {
          ...part,
          state: "approval-responded",
          approval: { ...p.approval, approved: decisions[p.toolCallId] },
        };
      }),
    } as UIMessage;
    return {
      autoSends: lastAssistantMessageIsCompleteWithApprovalResponses({
        messages: [userMessage, answered],
      }),
      wire: slimSubmitMessageForWire(answered),
    };
  }

  describe("the route's own step 1 asked the user (schema shared with the route)", () => {
    // Catches: the agent running a call the user never approved, on top of the request the route's
    // own step 1 already sent to the browser (it used to add a second, pre-approved one).
    it("ends the first turn with the route's single request, no run and no model call", async () => {
      const { harness, turn, deleteCalls, modelCalls, browserChunks, uiMessages } = await handOver(
        "a",
        { routeTools: routeSchemaTools([DELETE_CALL], true), agent: { schemaGate: true } }
      );
      try {
        const asked = approvalRequests(browserChunks);
        expect(asked).toHaveLength(1);
        expect(deleteCalls).toEqual([]);
        expect(modelCalls()).toBe(0);
        // The agent adds nothing to the stream: the browser already has the request.
        expect(approvalRequests(turn.chunks)).toHaveLength(0);
        expect(errorChunks(turn.chunks)).toEqual([]);
        // onTurnComplete fired, with the tool part waiting for the user under the route's id.
        expect(uiMessages).toHaveLength(1);
        const saved = toolPartsOf(uiMessages[0], "tool-deleteFile");
        expect(saved).toHaveLength(1);
        expect(saved[0]).toMatchObject({
          state: "approval-requested",
          approval: { id: asked[0]!.approvalId },
        });
        // In the browser the one request leaves the message complete once answered, so the
        // documented auto-send fires, and what it posts runs the tool once.
        const answered = answerInBrowser(await foldBrowserMessage(browserChunks, turn.chunks), {
          [DELETE_CALL.id]: true,
        });
        expect(answered.autoSends).toBe(true);
        await harness.sendMessage(answered.wire);
        expect(deleteCalls).toEqual([DELETE_INPUT]);
      } finally {
        await harness.close();
      }
    });

    it("approving on the next turn runs the tool once and step 2 joins the same message", async () => {
      const { harness, browserChunks, handover, deleteCalls, modelCalls, uiMessages } =
        await handOver("b", {
          routeTools: routeSchemaTools([DELETE_CALL], true),
          agent: { schemaGate: true },
        });
      try {
        const answer = await respond(
          harness,
          handover.messageId,
          approvalRequests(browserChunks)[0]!,
          true
        );
        expect(deleteCalls).toEqual([DELETE_INPUT]);
        expect(modelCalls()).toBe(1);
        expect(approvalRequests(answer.chunks)).toHaveLength(0);
        expect(errorChunks(answer.chunks)).toEqual([]);
        const start = answer.chunks.find((c) => c.type === "start");
        expect(start?.messageId).toBe(handover.messageId);
        expect(uiMessages).toHaveLength(2);
        expect(uiMessages[1]!.filter((m) => m.role === "assistant").map((m) => m.id)).toEqual([
          handover.messageId,
        ]);
        expect(toolPartsOf(uiMessages[1], "tool-deleteFile")).toMatchObject([
          { state: "output-available" },
        ]);
      } finally {
        await harness.close();
      }
    });

    it("denying on the next turn never runs the tool", async () => {
      const { harness, browserChunks, handover, deleteCalls } = await handOver("c", {
        routeTools: routeSchemaTools([DELETE_CALL], true),
        agent: { schemaGate: true },
      });
      try {
        const answer = await respond(
          harness,
          handover.messageId,
          approvalRequests(browserChunks)[0]!,
          false
        );
        expect(deleteCalls).toEqual([]);
        expect(errorChunks(answer.chunks)).toEqual([]);
      } finally {
        await harness.close();
      }
    });

    // Catches: a held step leaving its other calls waiting in the browser, so the approvals the user
    // gives never complete the message and `useChat` never sends them (the step hangs).
    describe("a mixed step (one call gated on the schema, one not)", () => {
      const calls = [LOOKUP_CALL, DELETE_CALL];
      const setup = (name: string) =>
        handOver(name, {
          routeTools: routeSchemaTools(calls, true),
          routeCalls: calls,
          agent: { schemaGate: true },
        });

      it("asks the user about every call of the step, once each, and runs nothing yet", async () => {
        const { harness, turn, browserChunks, deleteCalls, lookupCalls, modelCalls, uiMessages } =
          await setup("d");
        try {
          expect(errorChunks(turn.chunks)).toEqual([]);
          const requests = [...approvalRequests(browserChunks), ...approvalRequests(turn.chunks)];
          expect(requests.map((r) => r.toolCallId).sort()).toEqual(
            [DELETE_CALL.id, LOOKUP_CALL.id].sort()
          );
          // The route asked about the gated call; the agent asks about the other, into the same message.
          expect(approvalRequests(browserChunks).map((r) => r.toolCallId)).toEqual([
            DELETE_CALL.id,
          ]);
          expect(approvalRequests(turn.chunks).map((r) => r.toolCallId)).toEqual([LOOKUP_CALL.id]);
          const start = turn.chunks.find((c) => c.type === "start");
          expect(start?.messageId).toBe(browserChunks.find((c) => c.type === "start")?.messageId);
          // Saved under the same ids the browser was shown, so the answers match.
          for (const [type, request] of [
            ["tool-deleteFile", approvalRequests(browserChunks)[0]!],
            ["tool-lookup", approvalRequests(turn.chunks)[0]!],
          ] as const) {
            expect(toolPartsOf(uiMessages[0], type)).toMatchObject([
              { state: "approval-requested", approval: { id: request.approvalId } },
            ]);
          }
          expect({
            lookup: lookupCalls.length,
            delete: deleteCalls.length,
            model: modelCalls(),
          }).toEqual({ lookup: 0, delete: 0, model: 0 });
        } finally {
          await harness.close();
        }
      });

      // The user can take longer than the run stays alive: a later run loads the saved message, and
      // the answers still match the requests saved with it.
      it("answers from a later run that loads the saved message", async () => {
        const held = await setup("d-later");
        let saved: UIMessage[];
        let wire: UIMessage;
        try {
          saved = held.uiMessages[0]!;
          const answered = answerInBrowser(
            await foldBrowserMessage(held.browserChunks, held.turn.chunks),
            { [LOOKUP_CALL.id]: true, [DELETE_CALL.id]: true }
          );
          expect(answered.autoSends).toBe(true);
          wire = answered.wire;
        } finally {
          await held.harness.close();
        }
        const later = buildAgent("head-start-approval.d-later", {
          schemaGate: true,
          history: saved,
        });
        const harness = mockChatAgent(later.agent, {
          chatId: "head-start-approval-d-later",
          mode: "continuation",
        });
        try {
          const answer = await harness.sendMessage(wire);
          expect(errorChunks(answer.chunks)).toEqual([]);
          expect(later.deleteCalls).toEqual([DELETE_INPUT]);
          expect(later.lookupCalls).toEqual([{ q: "notes" }]);
        } finally {
          await harness.close();
        }
      });

      it.each([
        ["approving both runs each exactly once", { lookup: true, delete: true }],
        ["denying the gated call runs only the other", { lookup: true, delete: false }],
        ["denying the other call runs only the gated one", { lookup: false, delete: true }],
      ])("%s", async (_name, answers) => {
        const { harness, turn, browserChunks, deleteCalls, lookupCalls, modelCalls } = await setup(
          `d-${answers.lookup}-${answers.delete}`
        );
        try {
          const answered = answerInBrowser(await foldBrowserMessage(browserChunks, turn.chunks), {
            [LOOKUP_CALL.id]: answers.lookup,
            [DELETE_CALL.id]: answers.delete,
          });
          // The browser's auto-send fires only when every call of the message is answered.
          expect(answered.autoSends).toBe(true);
          const answer = await harness.sendMessage(answered.wire);
          expect(errorChunks(answer.chunks)).toEqual([]);
          expect(lookupCalls).toEqual(answers.lookup ? [{ q: "notes" }] : []);
          expect(deleteCalls).toEqual(answers.delete ? [DELETE_INPUT] : []);
          expect(modelCalls()).toBe(1);
        } finally {
          await harness.close();
        }
      });
    });

    it("a needsApproval function on the schema holds one input and lets the other through", async () => {
      const gate = (input: { path: string }) => input.path.startsWith("/workspace/");
      const held = await handOver("e-true", {
        routeTools: routeSchemaTools([DELETE_CALL], gate),
        agent: { schemaGate: gate },
      });
      try {
        expect(approvalRequests(held.browserChunks)).toHaveLength(1);
        expect(held.deleteCalls).toEqual([]);
        expect(held.modelCalls()).toBe(0);
        expect(held.uiMessages).toHaveLength(1);
      } finally {
        await held.harness.close();
      }

      const openCall = { ...DELETE_CALL, input: { path: "/tmp/scratch.txt" } };
      const open = await handOver("e-false", {
        routeTools: routeSchemaTools([openCall], gate),
        routeCalls: [openCall],
        // The agent's tools go to run's streamText, where the synchronous rule is decided.
        agent: { schemaGate: gate },
      });
      try {
        expect(approvalRequests(open.browserChunks)).toHaveLength(0);
        expect(open.deleteCalls).toEqual([{ path: "/tmp/scratch.txt" }]);
        expect(open.modelCalls()).toBe(1);
        expect(errorChunks(open.turn.chunks)).toEqual([]);
      } finally {
        await open.harness.close();
      }
    });

    // Catches: ai@7's `toolApproval` option (not the schema) on the route not being honoured.
    it.skipIf(!AI_SDK_7)("holds a call the route's toolApproval sends to the user", async () => {
      const held = await handOver("ta-user", {
        routeTools: routeSchemaTools([DELETE_CALL]),
        routeToolApproval: { deleteFile: "user-approval" },
        agent: {},
      });
      try {
        expect(approvalRequests(held.browserChunks)).toHaveLength(1);
        expect(held.deleteCalls).toEqual([]);
        expect(held.modelCalls()).toBe(0);
        const answer = await respond(
          held.harness,
          held.handover.messageId,
          approvalRequests(held.browserChunks)[0]!,
          true
        );
        expect(errorChunks(answer.chunks)).toEqual([]);
        expect(held.deleteCalls).toEqual([DELETE_INPUT]);
      } finally {
        await held.harness.close();
      }
    });
  });

  describe("the saved request and the calls the route already ran", () => {
    /**
     * What the browser holds after a reload: the assistant message rebuilt from the agent's saved
     * snapshot, answered the way `addToolApprovalResponse` does, with the slim message it posts.
     */
    const reloadAndAnswer = (saved: UIMessage[], decisions: Record<string, boolean>) =>
      answerInBrowser(saved.at(-1)!, decisions);

    /** A later run, as after the user took longer than the run stays alive: it loads the snapshot. */
    async function answerInLaterRun(
      name: string,
      agent: AgentOptions,
      saved: UIMessage[],
      wire: UIMessage
    ) {
      const later = buildAgent(`head-start-approval.${name}-later`, { ...agent, history: saved });
      const harness = mockChatAgent(later.agent, {
        chatId: `head-start-approval-${name}`,
        mode: "continuation",
      });
      try {
        const answer = await harness.sendMessage(wire);
        return { ...later, answer };
      } finally {
        await harness.close();
      }
    }

    // A schema that changes its input on every pass, so an approval validated against its own output
    // instead of the request's `inputSchemaInput` is refused.
    const bang = z.object({ path: z.string() }).transform((v) => ({ path: `${v.path}!` }));
    const BANGED = { path: `${DELETE_INPUT.path}!` };

    describe.skipIf(!AI_SDK_7)("on AI SDK 7", () => {
      // Catches: the saved request keeping only its id, so the user's approval (answered from the
      // saved message after a reload) fails AI SDK 7's check of the approved input and never runs.
      it("saves the route's inputSchemaInput and the approval runs once after a reload", async () => {
        const held = await handOver("rt-input", {
          routeTools: routeSchemaTools([DELETE_CALL], true, bang),
          agent: { schemaGate: true, deleteInput: bang },
        });
        let saved: UIMessage[];
        let wire: UIMessage;
        try {
          const request = approvalRequests(held.browserChunks)[0]!;
          expect(request.inputSchemaInput).toEqual(DELETE_INPUT);
          saved = held.uiMessages[0]!;
          expect(toolPartsOf(saved, "tool-deleteFile")).toMatchObject([
            {
              state: "approval-requested",
              approval: { id: request.approvalId, inputSchemaInput: DELETE_INPUT },
            },
          ]);
          const answered = reloadAndAnswer(saved, { [DELETE_CALL.id]: true });
          expect(answered.autoSends).toBe(true);
          wire = answered.wire;
        } finally {
          await held.harness.close();
        }
        const later = await answerInLaterRun(
          "rt-input",
          { schemaGate: true, deleteInput: bang },
          saved,
          wire
        );
        expect(errorChunks(later.answer.chunks)).toEqual([]);
        expect(reportedErrors(later.answer.chunks)).toEqual([]);
        expect(later.deleteCalls).toEqual([BANGED]);
      });

      // Catches: the saved request losing the route's signature, so an approval after a reload is
      // refused when the agent verifies approvals with `experimental_toolApprovalSecret`.
      it("saves the route's signature and the approval runs once after a reload", async () => {
        const secret = crypto.randomUUID();
        const held = await handOver("rt-sig", {
          routeTools: routeSchemaTools([DELETE_CALL], true),
          routeApprovalSecret: secret,
          agent: { schemaGate: true, approvalSecret: secret },
        });
        let saved: UIMessage[];
        let wire: UIMessage;
        try {
          const request = approvalRequests(held.browserChunks)[0]!;
          expect(request.signature).toEqual(expect.any(String));
          saved = held.uiMessages[0]!;
          expect(toolPartsOf(saved, "tool-deleteFile")).toMatchObject([
            { state: "approval-requested", approval: { signature: request.signature } },
          ]);
          wire = reloadAndAnswer(saved, { [DELETE_CALL.id]: true }).wire;
        } finally {
          await held.harness.close();
        }
        const later = await answerInLaterRun(
          "rt-sig",
          { schemaGate: true, approvalSecret: secret },
          saved,
          wire
        );
        expect(reportedErrors(later.answer.chunks)).toEqual([]);
        expect(later.deleteCalls).toEqual([DELETE_INPUT]);
      });

      // Catches: the saved request dropping the reason the route's toolApproval gave, which the
      // browser's own message carries as `requestReason` (AI SDK 7's UI message stream).
      it("saves the reason the route gave for asking", async () => {
        const held = await handOver("rt-reason", {
          routeTools: routeSchemaTools([DELETE_CALL]),
          routeToolApproval: { deleteFile: { type: "user-approval", reason: "ask first" } },
          agent: {},
        });
        try {
          const request = approvalRequests(held.browserChunks)[0] as Chunk & { reason?: string };
          expect(request.reason).toBe("ask first");
          expect(toolPartsOf(held.uiMessages[0], "tool-deleteFile")).toMatchObject([
            { state: "approval-requested", approval: { requestReason: "ask first" } },
          ]);
        } finally {
          await held.harness.close();
        }
      });

      // Catches: an automatic approval (AI SDK 7's own request and response for a call that needs no
      // one) losing its flag when the partial is saved as a UI message.
      it("keeps an automatic approval's flag and the request's reason", () => {
        const partial = [
          {
            role: "assistant",
            content: [
              { type: "tool-call", toolCallId: "c1", toolName: "x", input: {} },
              {
                type: "tool-approval-request",
                toolCallId: "c1",
                approvalId: "aitxt-1",
                isAutomatic: true,
                reason: "policy",
              },
            ],
          },
          {
            role: "tool",
            content: [{ type: "tool-approval-response", approvalId: "aitxt-1", approved: true }],
          },
        ] as never;
        expect(handoverApprovalState(readHandoverApprovals(partial), "c1")).toEqual({
          state: "approval-responded",
          approval: { id: "aitxt-1", approved: true, requestReason: "policy", isAutomatic: true },
        });
      });

      // A call the route ran itself under an automatic approval (its `toolApproval` returned
      // `approved`) has its result in the partial. The route's tool executes, the agent's too.
      describe.each([
        ["held at the splice (the route asked about deleteFile)", { schemaGate: true }],
        ["held at the bound streamText (only the agent's deleteFile asks)", { agentGate: true }],
      ] as const)("a call the route already ran, %s", (where, gate) => {
        const heldWithRouteRun = async (name: string) => {
          const routeRan: unknown[] = [];
          const routeTools = {
            lookup: tool({
              ...lookupSchema,
              execute: async (input: unknown) => {
                routeRan.push(input);
                return { found: "route" };
              },
            }),
            deleteFile: tool(deleteFileSchema("schemaGate" in gate ? true : undefined) as never),
          } as ToolSet;
          const held = await handOver(`rt-ran-${name}-${Object.keys(gate)[0]}`, {
            routeTools,
            routeCalls: [LOOKUP_CALL, DELETE_CALL],
            routeToolApproval: { lookup: "approved" },
            agent: gate,
          });
          return { ...held, routeRan };
        };

        // Catches: the held message saving a call the route already ran as an approved response
        // with no result, so answering the held call after a reload makes the AI SDK run it a
        // second time on the agent. (It is saved `input-available`, as on `main`, not with the
        // route's model-side result, which `toModelOutput` would convert again on reload.)
        it("does not run it again when the held call is answered after a reload", async () => {
          const held = await heldWithRouteRun("reload");
          let saved: UIMessage[];
          let wire: UIMessage;
          try {
            expect(held.routeRan).toEqual([LOOKUP_CALL.input]);
            saved = held.uiMessages[0]!;
            // Saved as `main` saves a call the step holds: no output, so the AI SDK has nothing
            // to run from history and the route's own result is never converted twice.
            const savedLookup = toolPartsOf(saved, "tool-lookup");
            expect(savedLookup).toMatchObject([{ state: "input-available" }]);
            expect(savedLookup[0]).not.toHaveProperty("output");
            // `useChat` does not auto-send from this message (the route's call has no output
            // there): a known gap, as on `main`. The answer is posted here as the app would.
            wire = reloadAndAnswer(saved, { [DELETE_CALL.id]: true }).wire;
          } finally {
            await held.harness.close();
          }
          const later = await answerInLaterRun(
            `rt-ran-reload-${Object.keys(gate)[0]}`,
            gate,
            saved,
            wire
          );
          expect(reportedErrors(later.answer.chunks)).toEqual([]);
          expect(later.deleteCalls).toEqual([DELETE_INPUT]);
          expect(later.lookupCalls).toEqual([]);
        });

        // Catches: the fix for the reload case breaking the live answer, where the browser still
        // holds the route's output.
        it("does not run it on the agent when the held call is answered live", async () => {
          const held = await heldWithRouteRun("live");
          try {
            const answered = answerInBrowser(
              await foldBrowserMessage(held.browserChunks, held.turn.chunks),
              { [DELETE_CALL.id]: true }
            );
            expect(answered.autoSends).toBe(true);
            const answer = await held.harness.sendMessage(answered.wire);
            expect(reportedErrors(answer.chunks)).toEqual([]);
            expect(held.deleteCalls).toEqual([DELETE_INPUT]);
            expect(held.lookupCalls).toEqual([]);
          } finally {
            await held.harness.close();
          }
        });
      });
    });
  });

  describe("only the agent's tool needs approval (not declared on the shared schema)", () => {
    const calls = [LOOKUP_CALL, DELETE_CALL];
    type Run = Awaited<ReturnType<typeof handOver>>;

    /** The route's step 1 calls both tools; only the agent knows `deleteFile` needs approval. */
    const handed = (name: string, agent: AgentOptions, only?: RouteCall) =>
      handOver(name, {
        routeTools: routeSchemaTools(only ? [only] : calls),
        routeCalls: only ? [only] : calls,
        agent,
      });

    /** Answers the held message the way the browser does, then sends what `useChat` would send. */
    const answerHeld = async (run: Run, decisions: Record<string, boolean>) => {
      const answered = answerInBrowser(
        await foldBrowserMessage(run.browserChunks, run.turn.chunks),
        decisions
      );
      expect(answered.autoSends).toBe(true);
      return run.harness.sendMessage(answered.wire);
    };

    /** The turn ended awaiting the user, with every call of the step asked and nothing run. */
    const expectHeld = (run: Run, askedCalls: RouteCall[] = calls) => {
      expect(errorChunks(run.turn.chunks)).toEqual([]);
      expect(toolErrors(run.turn.chunks)).toEqual([]);
      const asked = approvalRequests(run.turn.chunks);
      expect(asked.map((r) => r.toolCallId).sort()).toEqual(askedCalls.map((c) => c.id).sort());
      // The ids belong to the agent, so a user's answer is never mistaken for the route's approval.
      for (const request of asked) expect(request.approvalId).toMatch(/^handover-asked-/);
      expect(run.deleteCalls).toEqual([]);
      expect(run.lookupCalls).toEqual([]);
      expect(run.modelCalls()).toBe(0);
      expect(run.uiMessages).toHaveLength(1);
      for (const call of askedCalls) {
        expect(toolPartsOf(run.uiMessages[0], `tool-${call.name}`)).toMatchObject([
          { state: "approval-requested" },
        ]);
      }
    };

    describe.each([
      ["tools given to streamText inside run", undefined],
      ["tools given to chat.agent({ tools })", "option"],
    ] as const)("%s", (_where, toolsVia) => {
      // Catches: a handed-over call the agent's own tool gates running as soon as the agent takes
      // over (the route approved it on the user's behalf), or being refused with an error instead
      // of asking the user.
      it("holds the step and asks about every call, running nothing", async () => {
        const run = await handed("g-hold", { agentGate: true, toolsVia });
        try {
          expectHeld(run);
        } finally {
          await run.harness.close();
        }
      });

      // Catches: the AI SDK not running an approved call on the next turn (or running a denied one).
      it.each([
        ["approving both runs each exactly once", { lookup: true, delete: true }],
        ["denying the gated call runs only the other", { lookup: true, delete: false }],
        ["denying both runs nothing", { lookup: false, delete: false }],
      ])("%s", async (_name, answers) => {
        const run = await handed(`g-answer-${toolsVia}-${answers.lookup}-${answers.delete}`, {
          agentGate: true,
          toolsVia,
        });
        try {
          const answer = await answerHeld(run, {
            [LOOKUP_CALL.id]: answers.lookup,
            [DELETE_CALL.id]: answers.delete,
          });
          expect(errorChunks(answer.chunks)).toEqual([]);
          expect(run.lookupCalls).toEqual(answers.lookup ? [{ q: "notes" }] : []);
          expect(run.deleteCalls).toEqual(answers.delete ? [DELETE_INPUT] : []);
          expect(run.modelCalls()).toBe(1);
        } finally {
          await run.harness.close();
        }
      });

      // Catches: failing open when the rule cannot be evaluated.
      it.each([
        [
          "throws",
          async () => {
            throw new Error("boom");
          },
        ],
        ["returns a non-boolean", async () => "yes"],
      ])("asks when the needsApproval function %s", async (_name, gate) => {
        const run = await handed(
          `g-bad-${_name.replace(/\W/g, "")}-${toolsVia}`,
          { agentGate: gate, toolsVia },
          DELETE_CALL
        );
        try {
          expectHeld(run, [DELETE_CALL]);
        } finally {
          await run.harness.close();
        }
      });

      // Catches: the agent wrapping or replacing a streaming tool's execute: an approved call
      // streams its preliminary outputs through the AI SDK on the next turn.
      it("an approved streaming tool streams on the next turn", async () => {
        const run = await handOver(`g-stream-${toolsVia}`, {
          routeTools: routeSchemaTools([LOOKUP_CALL]),
          routeCalls: [LOOKUP_CALL],
          agent: { streamingLookup: true, lookupGate: true, toolsVia },
        });
        try {
          expectHeld(run, [LOOKUP_CALL]);
          const answer = await answerHeld(run, { [LOOKUP_CALL.id]: true });
          expect(run.lookupCalls).toEqual([{ q: "notes" }]);
          const outputs = outputsOf(answer.chunks, LOOKUP_CALL.id);
          expect(outputs.filter((o) => o.preliminary).map((o) => o.output)).toContainEqual({
            found: "searching",
          });
          expect(outputs.at(-1)).toEqual({ preliminary: false, output: { found: true } });
        } finally {
          await run.harness.close();
        }
      });
    });

    // Catches: a needsApproval function on a chat.agent({ tools }) tool being decided at the splice
    // with no context and the agent's own messages, then let through, while run hands the call to
    // an AI SDK call with inputs that would make the rule ask. The inputs run will pass cannot be
    // known before run, so a function (sync or async) holds whatever it would return.
    it.each([
      ["a synchronous function that allows", () => false],
      ["an asynchronous function that allows", async () => false],
      ["a synchronous function that asks", () => true],
      ["an asynchronous function that asks", async () => true],
    ])(
      "holds a needsApproval function on a chat.agent tool even when it would allow: %s",
      async (name, gate) => {
        const run = await handed(
          `g-fn-option-${name.replace(/\W/g, "")}`,
          { agentGate: gate, toolsVia: "option" },
          DELETE_CALL
        );
        try {
          expectHeld(run, [DELETE_CALL]);
        } finally {
          await run.harness.close();
        }
      }
    );

    // Catches: holding a call whose tool on chat.agent({ tools }) has no rule that could ask.
    it.each([
      ["false", false],
      ["absent", undefined],
    ])("runs a call whose chat.agent tool declares needsApproval %s", async (name, gate) => {
      const run = await handed(
        `g-bool-${name}`,
        { ...(gate === undefined ? {} : { agentGate: gate }), toolsVia: "option" },
        DELETE_CALL
      );
      try {
        expect(approvalRequests(run.turn.chunks)).toEqual([]);
        expect(run.deleteCalls).toEqual([DELETE_INPUT]);
        expect(errorChunks(run.turn.chunks)).toEqual([]);
      } finally {
        await run.harness.close();
      }
    });

    // Tools that only run's streamText has are decided at that call, with the tools, toolApproval,
    // context and messages it really passes: a synchronous rule is evaluated, an asynchronous or
    // throwing one asks.
    describe("tools passed only to run's streamText", () => {
      it("a synchronous function that allows runs the call, one that asks holds it", async () => {
        const gate = (input: { path: string }) => input.path.startsWith("/workspace/");
        const held = await handed("g-fn-true", { agentGate: gate }, DELETE_CALL);
        try {
          expectHeld(held, [DELETE_CALL]);
        } finally {
          await held.harness.close();
        }

        const openCall = { ...DELETE_CALL, input: { path: "/tmp/scratch.txt" } };
        const open = await handed("g-fn-false", { agentGate: gate }, openCall);
        try {
          expect(approvalRequests(open.turn.chunks)).toEqual([]);
          expect(open.deleteCalls).toEqual([{ path: "/tmp/scratch.txt" }]);
          expect(open.modelCalls()).toBe(1);
          expect(errorChunks(open.turn.chunks)).toEqual([]);
        } finally {
          await open.harness.close();
        }
      });

      it("hands the function the call id and the messages before the step", async () => {
        const seen: Array<{ toolCallId?: string; messages?: unknown }> = [];
        const gate = (_input: unknown, options: { toolCallId?: string; messages?: unknown }) => {
          seen.push({ toolCallId: options.toolCallId, messages: options.messages });
          return false;
        };
        const run = await handed("g-fn-args", { agentGate: gate }, DELETE_CALL);
        try {
          const handedOver = seen.find((s) => s.toolCallId === DELETE_CALL.id);
          expect(handedOver).toBeDefined();
          // The conversation the route's step 1 saw: the user's message, not the step itself.
          expect((handedOver!.messages as Array<{ role: string }>).map((m) => m.role)).toEqual([
            "user",
          ]);
        } finally {
          await run.harness.close();
        }
      });

      // Catches: a rule the bound call cannot await being let through unasked.
      it("asks when an asynchronous rule cannot be decided at once", async () => {
        const openCall = { ...DELETE_CALL, input: { path: "/tmp/scratch.txt" } };
        const run = await handed("g-async-bound", { agentGate: async () => false }, openCall);
        try {
          expectHeld(run, [openCall]);
        } finally {
          await run.harness.close();
        }
      });
    });

    // Catches: customer code that swallows the error the bound streamText throws to hold the turn,
    // letting the call run or the turn answer as if nothing was held.
    it("holds the turn even when run swallows what the bound streamText throws", async () => {
      const run = await handed("g-swallow", { agentGate: true, swallowHold: true });
      try {
        expect(run.swallowed()).toBe(1);
        expectHeld(run);
      } finally {
        await run.harness.close();
      }
    });

    // Catches: the held turn also streaming whatever `run` answers with after it caught the hold:
    // the saved response must be the held message, not the held message plus a second reply.
    it("does not append what run returns after swallowing the hold", async () => {
      const run = await handed("g-fallback", {
        agentGate: true,
        swallowHold: true,
        fallbackAfterHold: true,
      });
      try {
        expect(run.swallowed()).toBe(1);
        expectHeld(run);
        expect(run.turn.chunks.filter((c) => c.type.startsWith("text-"))).toEqual([]);
        expect(JSON.stringify(run.uiMessages[0])).not.toContain("Fallback.");
      } finally {
        await run.harness.close();
      }
    });

    // Catches: a rule that throws synchronously failing open: the call runs without asking. (The
    // `async` rule above reaches the thenable branch instead of the catch.)
    it("asks when a synchronous needsApproval function throws", async () => {
      const run = await handed(
        "g-sync-throw",
        {
          agentGate: () => {
            throw new Error("boom");
          },
        },
        DELETE_CALL
      );
      try {
        expectHeld(run, [DELETE_CALL]);
      } finally {
        await run.harness.close();
      }
    });

    describe.skipIf(!AI_SDK_7)("on AI SDK 7", () => {
      // Catches: the same for a toolApproval function that throws synchronously.
      it("asks when a synchronous toolApproval function throws", async () => {
        const run = await handed(
          "g-sync-throw-ta",
          {
            toolApproval: () => {
              throw new Error("boom");
            },
          },
          DELETE_CALL
        );
        try {
          expectHeld(run, [DELETE_CALL]);
        } finally {
          await run.harness.close();
        }
      });
    });

    // Catches: a step handed to streamText as `prompt` (which the AI SDK reads approvals from just
    // like `messages`) running the gated call without asking.
    it("holds the step when run passes the conversation as prompt", async () => {
      const run = await handed("g-prompt", { agentGate: true, promptForm: true });
      try {
        expectHeld(run);
      } finally {
        await run.harness.close();
      }
    });

    // The step is decided once, by the bound `streamText` that runs it.
    describe("the bound streamText decides the step once", () => {
      // Catches: a later bound call that reuses the original messages (the route's synthetic
      // approvals, no results) with a tool that needs approval replaying the step unasked, once the
      // first call took the decision: it must throw before the AI SDK runs anything, and the gated
      // tool's own executor must not run.
      it("a later bound call replaying the step with a gated tool throws", async () => {
        const run = await handed("g-second-bound", { secondDecision: "bound" }, DELETE_CALL);
        try {
          expect(run.secondErrors()).toEqual([REPLAY_ERROR]);
          expect(run.secondExecuted()).toEqual([]);
          expect(approvalRequests(run.turn.chunks)).toEqual([]);
          expect(run.deleteCalls).toEqual([DELETE_INPUT]);
        } finally {
          await run.harness.close();
        }
      });

      // Catches: the replay guard throwing for a tool that needs no approval. Reuse of the same
      // messages by an ungated tool set behaves as on `main`: the AI SDK runs the approved call
      // again with that set's own executor.
      it("a later bound call replaying the step with an ungated tool does not throw", async () => {
        const run = await handed(
          "g-second-ungated",
          { secondDecision: "bound-ungated" },
          DELETE_CALL
        );
        try {
          expect(run.secondErrors()).toEqual([]);
          expect(run.deleteCalls).toEqual([DELETE_INPUT]);
          expect(run.secondExecuted()).toEqual([DELETE_INPUT]);
        } finally {
          await run.harness.close();
        }
      });

      // Catches: the replay guard throwing for a later call whose messages include the step's
      // results (the first call's response messages), which does not replay anything.
      it("a later bound call whose messages include the step's results does not throw", async () => {
        const run = await handed(
          "g-second-results",
          { secondDecision: "bound-with-results" },
          DELETE_CALL
        );
        try {
          expect(run.secondErrors()).toEqual([]);
          // The later stream started, completed and carried no error part.
          expect(run.secondStreams()).toHaveLength(1);
          expect(run.secondStreams()[0]).toContain("finish");
          expect(run.secondStreams()[0]).not.toContain("error");
          expect(run.secondExecuted()).toEqual([]);
          expect(run.deleteCalls).toEqual([DELETE_INPUT]);
        } finally {
          await run.harness.close();
        }
      });

      // Catches: the replay guard refusing a later call whose trailing tool message already holds the
      // step's result for the call (the AI SDK skips an approval that has one): it must start and
      // complete, and the gated tool's own executor must not run.
      it("a later bound call whose trailing message has the call's result does not throw", async () => {
        const run = await handed(
          "g-second-resolved",
          { secondDecision: "bound-resolved" },
          DELETE_CALL
        );
        try {
          expect(run.secondErrors()).toEqual([]);
          expect(run.secondStreams()).toHaveLength(1);
          expect(run.secondStreams()[0]).toContain("finish");
          expect(run.secondStreams()[0]).not.toContain("error");
          expect(run.secondExecuted()).toEqual([]);
        } finally {
          await run.harness.close();
        }
      });

      // Catches: a result for one call hiding an unresolved sibling: the call without a result is
      // still replayed by the AI SDK, so a gated tool for it still throws.
      it("a later bound call with one resolved and one unresolved call still throws", async () => {
        const run = await handed("g-second-partly", { secondDecision: "bound-partly-resolved" });
        try {
          expect(run.secondErrors()).toEqual([REPLAY_ERROR]);
          expect(run.secondExecuted()).toEqual([]);
        } finally {
          await run.harness.close();
        }
      });

      // Catches: a mixed step run in part (the first call runs A, skips B for want of an executor)
      // leaving the step pending, so a later call with B or A gated holds and asks about the whole
      // step, A included, and approving A runs it a second time. The step ran: the later call must
      // throw the replay error, nothing may be offered, and A ran exactly once.
      it.each([["b-gated"], ["a-gated"]] as const)(
        "a step run in part is not asked about again by a later call with %s",
        async (partialThenGated) => {
          const run = await handed(`g-partial-${partialThenGated}`, { partialThenGated });
          try {
            expect(run.secondErrors()).toEqual([REPLAY_ERROR]);
            expect(approvalRequests(run.turn.chunks)).toEqual([]);
            expect(run.lookupCalls).toEqual([LOOKUP_CALL.input]);
            expect(run.secondExecuted()).toEqual([]);
            expect(run.deleteCalls).toEqual([]);
          } finally {
            await run.harness.close();
          }
        }
      );

      describe.skipIf(!AI_SDK_7)("on AI SDK 7", () => {
        // Catches: a first call whose `toolApproval` denies the one call it has an executor for
        // (AI SDK 7 runs nothing for a denied call) taking the step as run, so a later call with
        // the other call gated is refused with the replay error instead of asking about it.
        it("a first call that denies its only executable call does not take the step", async () => {
          const run = await handed("g-partial-denied", {
            partialThenGated: "b-gated",
            partialFirstApproval: { lookup: "denied" },
          });
          try {
            expect(run.secondErrors()).toEqual(["HandoverHeldSignal"]);
            expectHeld(run);
          } finally {
            await run.harness.close();
          }
        });

        // Catches: the denied check reaching a call that is not denied: the control, where the same
        // first call takes the step and the later gated call gets the replay error.
        it("a first call that does not deny its executable call still takes the step", async () => {
          const run = await handed("g-partial-not-denied", {
            partialThenGated: "b-gated",
            partialFirstApproval: { lookup: "not-applicable" },
          });
          try {
            expect(run.secondErrors()).toEqual([REPLAY_ERROR]);
            expect(approvalRequests(run.turn.chunks)).toEqual([]);
            expect(run.lookupCalls).toEqual([LOOKUP_CALL.input]);
          } finally {
            await run.harness.close();
          }
        });
      });

      // Catches: a first call in `run` that does not run the handed-over step (a prompt-only title
      // call, a bound call with the conversation but a narrowed tool set, or schemas with no
      // executor, that the step cannot run on, or
      // messages ending on another step's approval) using up the decision, so `run`'s real call,
      // with the gated tool, runs the route's approved call unasked.
      it.each([["prompt"], ["narrowed"], ["foreign"], ["schema-only"]] as const)(
        "a first call that does not run the step (%s) does not use up the hold",
        async (preludeCall) => {
          const run = await handed(
            `g-prelude-${preludeCall}`,
            { agentGate: true, preludeCall },
            DELETE_CALL
          );
          try {
            expectHeld(run, [DELETE_CALL]);
            expect(approvalRequests(run.turn.chunks)).toHaveLength(1);
          } finally {
            await run.harness.close();
          }
        }
      );
    });

    // `chat.toStreamTextOptions({ tools })` is not part of the hold: it behaves as it does on a
    // normal turn, and a Head Start first turn does not check a gate declared only on the tools it
    // is given. Declare the gate on `chat.agent({ tools })`, or use the `streamText` `run` receives.
    describe("chat.toStreamTextOptions({ tools }) spread into ai's own streamText", () => {
      // Catches: nothing today: this pins a documented limit. If a hold is ever added for this path,
      // this test is the one to change on purpose; as it stands a gate declared only on the tools
      // given to `chat.toStreamTextOptions` is not held on a Head Start first turn, as on `main`.
      it("pins the documented limit: a gate only on the tools it is given is not held", async () => {
        const run = await handed(
          "g-tsto-limit",
          { agentGate: true, viaToStreamTextOptions: {} },
          DELETE_CALL
        );
        try {
          expect(approvalRequests(run.turn.chunks)).toEqual([]);
          expect(run.deleteCalls).toEqual([DELETE_INPUT]);
        } finally {
          await run.harness.close();
        }
      });

      // Catches: the same tool gated on `chat.agent({ tools })` running unasked when `run` reaches the
      // model through `chat.toStreamTextOptions`, the bound `streamText` or `ai`'s own `streamText`.
      it.each([
        ["chat.toStreamTextOptions", { viaToStreamTextOptions: {} }],
        ["the bound streamText", {}],
        ["ai's own streamText", { rawAi: "streamText" }],
      ] as const)("holds at the splice however run calls the model (%s)", async (name, how) => {
        const run = await handed(
          `g-limit-agent-tools-${name.replace(/\W/g, "")}`,
          { agentGate: true, toolsVia: "option", ...how },
          DELETE_CALL
        );
        try {
          expectHeld(run, [DELETE_CALL]);
        } finally {
          await run.harness.close();
        }
      });
    });

    // What only the bound streamText call has (a context, a toolApproval) is applied there.
    describe("a context or toolApproval passed at the bound streamText call", () => {
      const needsContext = (_input: unknown, options: Record<string, any>) =>
        (options.experimental_context ?? options.context)?.ask === true;

      // Catches: a needsApproval that asks only for the context the bound call passes running
      // unasked.
      it("holds when a context passed at the call makes needsApproval ask", async () => {
        const held = await handed(
          "g-ctx-held",
          { agentGate: needsContext, boundContext: { ask: true } },
          DELETE_CALL
        );
        try {
          expectHeld(held, [DELETE_CALL]);
        } finally {
          await held.harness.close();
        }
        const open = await handed(
          "g-ctx-open",
          { agentGate: needsContext, boundContext: { ask: false } },
          DELETE_CALL
        );
        try {
          expect(approvalRequests(open.turn.chunks)).toEqual([]);
          expect(open.deleteCalls).toEqual([DELETE_INPUT]);
        } finally {
          await open.harness.close();
        }
      });

      // Catches: a toolApproval passed at the call being skipped for a tool with no rule of its own.
      it.skipIf(!AI_SDK_7)("holds when a toolApproval passed at the call asks", async () => {
        const run = await handed(
          "g-ta-bound",
          { toolApproval: { deleteFile: "user-approval" }, toolsVia: "option" },
          DELETE_CALL
        );
        try {
          expectHeld(run, [DELETE_CALL]);
        } finally {
          await run.harness.close();
        }
      });
    });

    // A rule on chat.agent({ tools }) that asks for a handed-over call is committed at the splice,
    // before run: whatever run passes to its streamText afterwards (its own tool set, a toolApproval)
    // cannot loosen it. Failing closed over-asks, and the user's rule is what asked.
    describe("a rule on chat.agent({ tools }) that asks, whatever run passes afterwards", () => {
      const replacement = (deleteCalls: unknown[]) => ({
        deleteFile: tool({
          ...deleteFileSchema(false),
          execute: async (input) => {
            deleteCalls.push(input);
            return { deleted: true };
          },
        }),
      });

      // Catches: a call the agent's tool gates running unasked because run passes its own tool for
      // it without needsApproval (the tools contract: naming `tools` replaces the agent's).
      it("holds even when run passes its own ungated tool for the call", async () => {
        const run = await handed(
          "g-run-replaces",
          { agentGate: true, toolsVia: "option", runTools: replacement },
          DELETE_CALL
        );
        try {
          expectHeld(run, [DELETE_CALL]);
        } finally {
          await run.harness.close();
        }
      });

      // Catches: the same, when run leaves the gated tool out of its tool set altogether.
      it("holds even when run's streamText has no tool for the call", async () => {
        const run = await handed(
          "g-run-omits",
          { agentGate: true, toolsVia: "option", runTools: () => ({}) },
          DELETE_CALL
        );
        try {
          expectHeld(run, [DELETE_CALL]);
        } finally {
          await run.harness.close();
        }
      });

      // Catches: a run that calls `ai`'s own streamText, generateText or a ToolLoopAgent (no hook
      // there, the AI SDK runs the route's approved call from history) running a call the agent's
      // tool gates: the turn is held at the splice, before run.
      it.each([["streamText"], ["generateText"], ["toolLoopAgent"]] as const)(
        "holds and runs nothing when run calls ai's own %s",
        async (rawAi) => {
          const run = await handed(
            `g-raw-${rawAi}`,
            { agentGate: true, toolsVia: "option", rawAi },
            DELETE_CALL
          );
          try {
            expectHeld(run, [DELETE_CALL]);
          } finally {
            await run.harness.close();
          }
        }
      );

      // Catches: a function rule on a chat.agent tool allowed at the splice (no context there) and
      // then run's own ai call passing a context that makes it ask: the AI SDK runs the
      // pre-approved call without checking needsApproval again.
      it.each([["streamText"], ["generateText"], ["toolLoopAgent"]] as const)(
        "holds when a rule asks only for the context run's own ai %s passes",
        async (rawAi) => {
          const run = await handed(
            `g-raw-ctx-${rawAi}`,
            {
              agentGate: (_input: unknown, options: Record<string, any>) =>
                (options.experimental_context ?? options.context)?.ask === true,
              toolsVia: "option",
              rawAi,
              boundContext: { ask: true },
            },
            DELETE_CALL
          );
          try {
            expectHeld(run, [DELETE_CALL]);
          } finally {
            await run.harness.close();
          }
        }
      );

      // Catches: the user not being asked when run passes the gated tool itself: the hold moved
      // to the bound call must still hold for the tools run really passes.
      it("still asks when run passes the gated tool itself", async () => {
        const run = await handed(
          "g-run-same",
          {
            agentGate: true,
            toolsVia: "option",
            runTools: (deleteCalls) => ({
              deleteFile: tool({
                ...deleteFileSchema(true),
                execute: async (input) => {
                  deleteCalls.push(input);
                  return { deleted: true };
                },
              }),
            }),
          },
          DELETE_CALL
        );
        try {
          expectHeld(run, [DELETE_CALL]);
        } finally {
          await run.harness.close();
        }
      });
    });

    // Catches: the bound call deciding on the conversation the agent held, not the one `run` hands the
    // AI SDK. `prepareMessages` changes it after the splice, and needsApproval receives the messages.
    // The tool is passed only to `run`'s `streamText`, so the splice never sees it: this holds or
    // runs at the bound call alone.
    describe("a rule that reads the messages, after prepareMessages changed them", () => {
      const marker = "PREPARED-MARKER";
      const asksOnMarker = (_input: unknown, options: { messages?: ModelMessage[] }) =>
        JSON.stringify(options.messages ?? []).includes(marker);

      it("holds at the bound call when the prepared conversation makes it ask", async () => {
        const run = await handed(
          "g-prepared-asks",
          { agentGate: asksOnMarker, prepareMarker: marker },
          DELETE_CALL
        );
        try {
          expectHeld(run, [DELETE_CALL]);
        } finally {
          await run.harness.close();
        }
      });

      it("runs at the bound call when the prepared conversation does not make it ask", async () => {
        const run = await handed(
          "g-prepared-open",
          { agentGate: asksOnMarker, prepareMarker: "something else" },
          DELETE_CALL
        );
        try {
          expect(approvalRequests(run.turn.chunks)).toEqual([]);
          expect(run.deleteCalls).toEqual([DELETE_INPUT]);
          expect(errorChunks(run.turn.chunks)).toEqual([]);
        } finally {
          await run.harness.close();
        }
      });
    });

    // Catches: a rule that needs a context the agent cannot validate being let through.
    it("asks about a needsApproval function on a tool with a contextSchema", async () => {
      const run = await handed(
        "g-ctxschema-fn",
        { agentGate: () => false, contextSchema: true },
        DELETE_CALL
      );
      try {
        expectHeld(run, [DELETE_CALL]);
      } finally {
        await run.harness.close();
      }
    });

    it("never runs a call to a tool the agent does not have", async () => {
      const { harness, deleteCalls } = await handOver("g-unknown", {
        routeTools: routeSchemaTools(),
        agent: { omitDelete: true },
      });
      try {
        expect(deleteCalls).toEqual([]);
      } finally {
        await harness.close();
      }
    });

    // A schema that changes its input: the agent decides on the input the partial holds and leaves
    // validation to the AI SDK, so the tool runs with what the AI SDK passes it. AI SDK 7 checks an
    // approved call's input against the schema again, which a transform cannot pass.
    it.skipIf(AI_SDK_7)("a schema that transforms its input works, held or not", async () => {
      const toPath = z.object({ path: z.string() }).transform((v) => v.path);
      const seen: unknown[] = [];
      const gate = (input: unknown, options: { toolCallId?: string }) => {
        if (options.toolCallId === DELETE_CALL.id) seen.push(input);
        return false;
      };
      const open = await handOver("g-transform", {
        routeTools: routeSchemaTools([DELETE_CALL], undefined, toPath),
        agent: { agentGate: gate, deleteInput: toPath },
      });
      try {
        expect(toolErrors(open.turn.chunks)).toEqual([]);
        expect(open.deleteCalls).toEqual([DELETE_INPUT.path]);
        expect(seen.length).toBeGreaterThan(0);
        for (const input of seen) expect(input).toEqual(open.deleteCalls[0]);
      } finally {
        await open.harness.close();
      }

      const held = await handOver("g-transform-held", {
        routeTools: routeSchemaTools([DELETE_CALL], undefined, toPath),
        agent: { agentGate: true, deleteInput: toPath },
      });
      try {
        expect(approvalRequests(held.turn.chunks)).toHaveLength(1);
        expect(held.deleteCalls).toEqual([]);
        const answer = await answerHeld(held, { [DELETE_CALL.id]: true });
        expect(errorChunks(answer.chunks)).toEqual([]);
        expect(held.deleteCalls).toEqual([DELETE_INPUT.path]);
      } finally {
        await held.harness.close();
      }
    });

    // The rules get the input as the partial holds it, whatever the agent's schema says about it.
    it("gives needsApproval the input as it is when it does not match the agent's schema", async () => {
      // The route's schema accepts a number for `path`; the agent's does not.
      const badCall = { ...DELETE_CALL, input: { path: 42 } };
      const seen: unknown[] = [];
      const run = await handOver("g-badinput", {
        routeTools: routeSchemaTools([badCall], undefined, z.object({ path: z.any() })),
        routeCalls: [badCall],
        agent: {
          agentGate: (input: unknown) => {
            seen.push(input);
            return false;
          },
        },
      });
      try {
        expect(seen).toEqual([{ path: 42 }]);
      } finally {
        await run.harness.close();
      }
    });

    describe.skipIf(!AI_SDK_7)("with AI SDK 7's toolApproval option on the agent", () => {
      it.each([
        ["user-approval", "asks"],
        [{ type: "user-approval", reason: "ask first" }, "asks"],
        ["approved", "runs"],
        ["not-applicable", "runs"],
        [undefined, "runs"],
      ] as const)("status %j: the agent %s", async (status, outcome) => {
        const name = `ta-${JSON.stringify(status ?? "undefined")}`.replace(/\W/g, "");
        const run = await handed(name, { toolApproval: { deleteFile: status } }, DELETE_CALL);
        try {
          if (outcome === "asks") {
            expectHeld(run, [DELETE_CALL]);
          } else {
            expect(run.deleteCalls).toEqual([DELETE_INPUT]);
            expect(approvalRequests(run.turn.chunks)).toEqual([]);
          }
        } finally {
          await run.harness.close();
        }
      });

      // Catches: the agent applying a denial itself: the AI SDK denies it on the turn it runs.
      it.each([["denied"], [{ type: "denied", reason: "not allowed" }]] as const)(
        "status %j is left to the AI SDK, which denies the call",
        async (status) => {
          const run = await handed(
            `ta-denied-${typeof status === "string" ? "s" : "o"}`,
            { toolApproval: { deleteFile: status } },
            DELETE_CALL
          );
          try {
            expect(run.deleteCalls).toEqual([]);
            expect(approvalRequests(run.turn.chunks)).toEqual([]);
            expect(run.turn.chunks.filter((c) => c.type === "tool-output-denied")).toHaveLength(1);
          } finally {
            await run.harness.close();
          }
        }
      );

      it("a per-tool function sees the input; a generic function sees the call and the tools", async () => {
        const perTool = await handed(
          "ta-fn",
          {
            toolApproval: {
              deleteFile: (input: { path: string }) =>
                input.path.startsWith("/workspace/") ? "user-approval" : "approved",
            },
          },
          DELETE_CALL
        );
        try {
          expectHeld(perTool, [DELETE_CALL]);
        } finally {
          await perTool.harness.close();
        }

        const generic = await handed(
          "ta-generic",
          {
            toolApproval: ({
              toolCall,
              tools,
            }: {
              toolCall: { toolName: string };
              tools: object;
            }) =>
              toolCall.toolName === "deleteFile" && "deleteFile" in tools
                ? "user-approval"
                : "approved",
          },
          DELETE_CALL
        );
        try {
          expectHeld(generic, [DELETE_CALL]);
        } finally {
          await generic.harness.close();
        }
      });

      // Catches: a per-tool toolApproval function on a tool with a contextSchema being run with a
      // context the agent cannot validate, and letting the call through.
      it("asks about a per-tool function on a tool with a contextSchema", async () => {
        const run = await handed(
          "ta-ctxschema",
          { toolApproval: { deleteFile: () => "approved" }, contextSchema: true },
          DELETE_CALL
        );
        try {
          expectHeld(run, [DELETE_CALL]);
        } finally {
          await run.harness.close();
        }
      });

      // Catches: a toolApproval function that answers later being let through unasked.
      it("asks when a toolApproval function answers asynchronously", async () => {
        const run = await handed(
          "ta-thenable",
          { toolApproval: async () => "approved" },
          DELETE_CALL
        );
        try {
          expectHeld(run, [DELETE_CALL]);
        } finally {
          await run.harness.close();
        }
      });

      // Catches: a toolApproval that permits the call running a call that run only has the
      // agent's tool for. Tools given to run's streamText are decided there, with the toolApproval.
      it("a toolApproval status wins over the tool's own needsApproval (tools via streamText)", async () => {
        const { harness, deleteCalls, turn } = await handed(
          "ta-wins-streamText",
          {
            agentGate: true,
            toolApproval: { deleteFile: "not-applicable" },
            toolsVia: "streamText",
          },
          DELETE_CALL
        );
        try {
          expect(deleteCalls).toEqual([DELETE_INPUT]);
          expect(approvalRequests(turn.chunks)).toEqual([]);
        } finally {
          await harness.close();
        }
      });

      // Catches: a toolApproval passed to run's streamText loosening a rule on chat.agent({ tools })
      // that asked at the splice: the hold is committed before run and nothing run passes undoes it.
      it("holds even when run's toolApproval would permit the call (tools via option)", async () => {
        const run = await handed(
          "ta-loosens-option",
          { agentGate: true, toolApproval: { deleteFile: "not-applicable" }, toolsVia: "option" },
          DELETE_CALL
        );
        try {
          expectHeld(run, [DELETE_CALL]);
        } finally {
          await run.harness.close();
        }
      });
    });
  });

  describe("provider metadata on a Head Start handover", () => {
    const CALL_META = { google: { thoughtSignature: "sig-call" } };
    const TEXT_META = { google: { thoughtSignature: "sig-text" } };

    // Catches: the held message dropping the provider metadata of the handed-over text and tool
    // call, so the model call that runs after the user approves sends them without it (a provider
    // that signs the call, such as a thought signature, refuses a call it cannot verify).
    it.each([
      ["held at the splice (the route asked)", { schemaGate: true }],
      ["held at the bound streamText (only the agent's tool asks)", { agentGate: true }],
    ] as const)("keeps it for the model call after approval, %s", async (_where, gate) => {
      const held = await handOver(`meta-${Object.keys(gate)[0]}`, {
        routeTools: routeSchemaTools([DELETE_CALL], "schemaGate" in gate ? true : undefined),
        routeCalls: [{ ...DELETE_CALL, providerMetadata: CALL_META }],
        routeText: "Let me delete that.",
        routeTextMetadata: TEXT_META,
        agent: gate,
      });
      try {
        const answered = answerInBrowser(
          await foldBrowserMessage(held.browserChunks, held.turn.chunks),
          { [DELETE_CALL.id]: true }
        );
        expect(answered.autoSends).toBe(true);
        await held.harness.sendMessage(answered.wire);
        expect(held.deleteCalls).toEqual([DELETE_INPUT]);
        const sent = held.prompts
          .at(-1)!
          .filter((m) => m.role === "assistant")
          .flatMap((m) => m.content as Array<{ type: string; providerOptions?: unknown }>);
        expect(sent.find((p) => p.type === "tool-call")?.providerOptions).toEqual(CALL_META);
        expect(sent.find((p) => p.type === "text")?.providerOptions).toEqual(TEXT_META);
      } finally {
        await held.harness.close();
      }
    });

    // Catches: the saved message losing the text and tool call's provider metadata, so that after a
    // reload (the answer rebuilt from the saved history, not the run that held the step) the model
    // call that follows is sent without it.
    it.each([
      ["held at the splice (the route asked)", { schemaGate: true }],
      ["held at the bound streamText (only the agent's tool asks)", { agentGate: true }],
    ] as const)("keeps it after a reload, %s", async (_where, gate) => {
      const held = await handOver(`meta-reload-${Object.keys(gate)[0]}`, {
        routeTools: routeSchemaTools([DELETE_CALL], "schemaGate" in gate ? true : undefined),
        routeCalls: [{ ...DELETE_CALL, providerMetadata: CALL_META }],
        routeText: "Let me delete that.",
        routeTextMetadata: TEXT_META,
        agent: gate,
      });
      let saved: UIMessage[];
      let wire: UIMessage;
      try {
        saved = held.uiMessages[0]!;
        wire = answerInBrowser(saved.at(-1)!, { [DELETE_CALL.id]: true }).wire;
      } finally {
        await held.harness.close();
      }
      const later = buildAgent(`head-start-approval.meta-reload-${Object.keys(gate)[0]}-later`, {
        ...gate,
        history: saved,
      });
      const harness = mockChatAgent(later.agent, {
        chatId: `head-start-approval-meta-reload-${Object.keys(gate)[0]}`,
        mode: "continuation",
      });
      try {
        await harness.sendMessage(wire);
        expect(later.deleteCalls).toEqual([DELETE_INPUT]);
        const sent = later.prompts
          .at(-1)!
          .filter((m) => m.role === "assistant")
          .flatMap((m) => m.content as Array<{ type: string; providerOptions?: unknown }>);
        expect(sent.find((p) => p.type === "tool-call")?.providerOptions).toEqual(CALL_META);
        expect(sent.find((p) => p.type === "text")?.providerOptions).toEqual(TEXT_META);
      } finally {
        await harness.close();
      }
    });

    // Catches: the handover keeping the route's provider metadata only when the step is held: an
    // ordinary handover must save the text and tool call with it too (as an ordinary turn and the
    // browser do), and the model call that follows must send it.
    it("keeps it on a handover that is not held, in the saved message and the next prompt", async () => {
      const run = await handOver("meta-open", {
        routeTools: routeSchemaTools([DELETE_CALL]),
        routeCalls: [{ ...DELETE_CALL, providerMetadata: CALL_META }],
        routeText: "Let me delete that.",
        routeTextMetadata: TEXT_META,
        agent: {},
      });
      try {
        expect(approvalRequests(run.turn.chunks)).toEqual([]);
        expect(run.deleteCalls).toEqual([DELETE_INPUT]);
        const parts = run.uiMessages[0]!.at(-1)!.parts as Array<{
          type: string;
          providerMetadata?: unknown;
          callProviderMetadata?: unknown;
        }>;
        expect(parts.find((p) => p.type === "tool-deleteFile")?.callProviderMetadata).toEqual(
          CALL_META
        );
        expect(parts.find((p) => p.type === "text")?.providerMetadata).toEqual(TEXT_META);
        const sent = run.prompts
          .at(-1)!
          .filter((m) => m.role === "assistant")
          .flatMap((m) => m.content as Array<{ type: string; providerOptions?: unknown }>);
        expect(sent.find((p) => p.type === "tool-call")?.providerOptions).toEqual(CALL_META);
        expect(sent.find((p) => p.type === "text")?.providerOptions).toEqual(TEXT_META);
      } finally {
        await run.harness.close();
      }
    });
  });

  describe("turns that are not held", () => {
    it("an ungated Head Start first turn still runs its tools and calls the model", async () => {
      const { harness, deleteCalls, modelCalls, turn } = await handOver("f", {
        routeTools: routeSchemaTools([DELETE_CALL]),
      });
      try {
        expect(deleteCalls).toEqual([DELETE_INPUT]);
        expect(modelCalls()).toBe(1);
        expect(approvalRequests(turn.chunks)).toHaveLength(0);
        expect(toolErrors(turn.chunks)).toEqual([]);
      } finally {
        await harness.close();
      }
    });

    // Catches: wrapping a tool declared `needsApproval: false`, which hides the async iterable a
    // plain `execute` returns inside a promise, so the result is the iterable instead of its output.
    it("leaves a tool declared needsApproval: false untouched", async () => {
      const { harness, lookupCalls, uiMessages } = await handOver("f-stream", {
        routeTools: routeSchemaTools([LOOKUP_CALL]),
        routeCalls: [LOOKUP_CALL],
        agent: { lookupGate: false, streamingLookup: true },
      });
      try {
        expect(lookupCalls).toEqual([{ q: "notes" }]);
        expect(toolPartsOf(uiMessages[0], "tool-lookup")).toMatchObject([
          { state: "output-available", output: { found: true } },
        ]);
      } finally {
        await harness.close();
      }
    });

    // Catches: wrapping a handed-over call whose `execute` is a plain function returning an async
    // iterable, which hid the iterable inside a promise (no preliminary outputs, and the iterable
    // object as the final output) whenever the tool's approval rules allowed the call.
    describe("a handed-over tool that streams from a plain function", () => {
      const streams = (
        name: string,
        agent: AgentOptions,
        extra: { routeToolApproval?: unknown } = {}
      ) =>
        handOver(name, {
          routeTools: routeSchemaTools([LOOKUP_CALL]),
          routeCalls: [LOOKUP_CALL],
          ...extra,
          agent: { streamingLookup: true, ...agent },
        });

      const expectStreamed = (run: Awaited<ReturnType<typeof streams>>) => {
        expect(run.lookupCalls).toEqual([{ q: "notes" }]);
        const outputs = outputsOf(run.turn.chunks, LOOKUP_CALL.id);
        expect(outputs.filter((o) => o.preliminary).map((o) => o.output)).toContainEqual({
          found: "searching",
        });
        expect(outputs.at(-1)).toEqual({ preliminary: false, output: { found: true } });
        expect(toolPartsOf(run.uiMessages[0], "tool-lookup")).toMatchObject([
          { state: "output-available", output: { found: true } },
        ]);
      };

      it("streams when a synchronous needsApproval function says no", async () => {
        const run = await streams("s-sync", { lookupGate: () => false });
        try {
          expectStreamed(run);
        } finally {
          await run.harness.close();
        }
      });

      it("holds a needsApproval function on a chat.agent tool even when it would allow", async () => {
        const run = await streams("s-async", { lookupGate: async () => false, toolsVia: "option" });
        try {
          expect(run.lookupCalls).toEqual([]);
          expect(approvalRequests(run.turn.chunks).map((r) => r.toolCallId)).toEqual([
            LOOKUP_CALL.id,
          ]);
        } finally {
          await run.harness.close();
        }
      });

      // Catches: a toolApproval map that names another tool wrapping this one.
      it.skipIf(!AI_SDK_7)(
        "is left unwrapped by a toolApproval map that names only another tool",
        async () => {
          const run = await streams("s-map", {
            lookupGate: false,
            toolApproval: { deleteFile: "user-approval" },
          });
          try {
            expectStreamed(run);
          } finally {
            await run.harness.close();
          }
        }
      );

      it.each([
        ["a synchronous", () => true],
        ["an asynchronous", async () => true],
        ["a boolean", true],
      ])(
        "holds and asks, then streams once approved, when %s needsApproval says yes",
        async (_name, gate) => {
          const run = await streams(`s-hold-${_name.replace(/\W/g, "")}`, { lookupGate: gate });
          try {
            expect(run.lookupCalls).toEqual([]);
            expect(approvalRequests(run.turn.chunks).map((r) => r.toolCallId)).toEqual([
              LOOKUP_CALL.id,
            ]);
            expect(run.modelCalls()).toBe(0);
          } finally {
            await run.harness.close();
          }
        }
      );
    });

    // Catches: the hold leaking onto a normal turn that asks the user and is then approved.
    it("a normal turn with a gated tool still asks, then runs the tool once when approved", async () => {
      const built = buildAgent("head-start-approval.normal", {
        schemaGate: true,
        firstStepCalls: [DELETE_CALL],
      });
      const harness = mockChatAgent(built.agent, { chatId: "head-start-approval-normal" });
      try {
        const first = await harness.sendMessage(userMessage);
        const asked = approvalRequests(first.chunks);
        expect(asked).toHaveLength(1);
        expect(built.deleteCalls).toEqual([]);
        const start = first.chunks.find((c) => c.type === "start") as Chunk;
        await respond(harness as never, start.messageId, asked[0]!, true);
        expect(built.deleteCalls).toEqual([DELETE_INPUT]);
        expect(toolErrors(first.chunks)).toEqual([]);
      } finally {
        await harness.close();
      }
    });
  });

  // ---------------------------------------------------------------------------------------------
  // The ordering matrix. Every cell is one Head Start first turn handed to an agent whose `run`
  // does something before (and then) its real call, with a gated call in the step, then the user's
  // answer. Whatever the cell, the same six invariants hold:
  //   1. no gated call executes before an approval;
  //   2. an approved gated call executes exactly once;
  //   3. a denied call never executes;
  //   4. a call the route already ran never executes again;
  //   5. an ungated handed-over call executes exactly once;
  //   6. the held turn emits approval requests for exactly the calls that need asking.
  //
  // Dimensions: what `run` does before its real call (PRELUDES), where the gate comes from and which
  // real call runs the step (GATE_REALS), the step's shape (SHAPES), the answer and when it comes
  // (FOLLOW_UPS). A control with no gate at all (`open`) checks the ungated calls run once.
  //
  // Pruned, because the combination cannot exist or runs the same code:
  //  - `toolApproval` exists on AI SDK 7 only, so the two `ta-*` gates are left out on AI SDK 6.
  //  - `toolApproval` is an option of the bound `streamText`. `chat.toStreamTextOptions` does not
  //    take it, and `ai`'s own `streamText` has no hook to read it, so `ta-*` runs on the bound call
  //    only.
  //  - A `needsApproval` function on a `chat.agent({ tools })` tool is held at the splice exactly like
  //    `true`, so the `fn` gate gives its tools to `run`'s call (decided at the bound call or in
  //    `toStreamTextOptions`) instead, which is the code path a function alone reaches.
  //  - A route-side `toolApproval` and a route schema's `needsApproval` both put the route's request
  //    in the partial; the `route` gate uses the schema, which exists on both majors.
  //  - `schema`, `route` and `agent-tools` are held at the splice, before `run`: the prelude and the
  //    real call are not reached on those cells today. They stay as the net should `run` ever be
  //    reached there. `fn` and `ta-*` are decided in `run`, where the prelude matters.
  //  - The answer and when it comes only touch the turn after the hold, whose `run` does the real
  //    call alone (the prelude belongs to the first turn). So the four follow-ups are crossed fully
  //    with gate x real call x shape, and cycled across the preludes, not multiplied by them: each
  //    prelude meets every follow-up, over the different groups.
  // ---------------------------------------------------------------------------------------------
  describe("matrix: no ordering or combination runs a gated call unasked or twice", () => {
    const READ_CALL: RouteCall = { id: "call_read", name: "readNote", input: { id: "n1" } };
    const RAN_CALL = LOOKUP_CALL;
    const FN_GATE = (input: { path: string }) => input.path.startsWith("/workspace/");

    type Prelude = "none" | "prompt" | "narrowed" | "two-calls";
    type Gate = "open" | "schema" | "route" | "agent-tools" | "fn" | "ta-user" | "ta-fn";
    type Real = "bound" | "ai";
    type Shape = "single" | "mixed";
    type FollowUp = { answer: "approve" | "deny"; when: "live" | "reload" };

    const PRELUDES: Prelude[] = ["none", "prompt", "narrowed", "two-calls"];
    const SHAPES: Shape[] = ["single", "mixed"];
    const FOLLOW_UPS: FollowUp[] = [
      { answer: "approve", when: "live" },
      { answer: "deny", when: "live" },
      { answer: "approve", when: "reload" },
      { answer: "deny", when: "reload" },
    ];
    const GATE_REALS: Array<[Gate, Real]> = [
      ["schema", "bound"],
      ["schema", "ai"],
      ["route", "bound"],
      ["route", "ai"],
      ["agent-tools", "bound"],
      ["agent-tools", "ai"],
      ["fn", "bound"],
      ...(AI_SDK_7
        ? ([
            ["ta-user", "bound"],
            ["ta-fn", "bound"],
          ] as Array<[Gate, Real]>)
        : []),
    ];

    type Cell = {
      name: string;
      prelude: Prelude;
      gate: Gate;
      real: Real;
      shape: Shape;
      followUp: FollowUp;
      /** After the real call ran the step, a later bound call carries it with a gated tool set. */
      afterRan?: boolean;
    };
    const cells: Cell[] = [];
    GATE_REALS.forEach(([gate, real], g) => {
      SHAPES.forEach((shape, s) => {
        PRELUDES.forEach((prelude, p) => {
          const followUp = FOLLOW_UPS[(p + g * SHAPES.length + s) % FOLLOW_UPS.length]!;
          cells.push({
            name: `${gate} via ${real}, ${shape} step, after ${prelude}, ${followUp.answer} ${followUp.when}`,
            prelude,
            gate,
            real,
            shape,
            followUp,
          });
        });
      });
    });

    // The control: nothing is gated, so nothing is held and the handed-over calls run on this turn,
    // once each, whatever `run` did before its real call.
    const openCells: Cell[] = [];
    for (const real of ["bound", "ai"] as const) {
      for (const shape of SHAPES) {
        for (const prelude of PRELUDES) {
          // Two calls that both carry the step run its approved calls once each: the AI SDK
          // executes approved history on every call that carries it, on `main` and outside Head
          // Start alike, so the matrix does not assert it.
          if (prelude === "two-calls") continue;
          openCells.push({
            name: `open via ${real}, ${shape} step, after ${prelude}`,
            prelude,
            gate: "open",
            real,
            shape,
            followUp: FOLLOW_UPS[0]!,
          });
        }
      }
    }

    // After the step ran (bound path): `run`'s real call runs it with nothing gated, then a later
    // bound call in the same `run` (a sub-agent's, say) replays the same messages with a gated tool
    // set. The step was decided and taken by the first call, which ran it once; the later call
    // throws before the AI SDK runs anything, and its tool's own executor never runs.
    for (const shape of SHAPES) {
      openCells.push({
        name: `open via bound, ${shape} step, then a later bound call replaying it with a gated tool set`,
        prelude: "none",
        gate: "open",
        real: "bound",
        shape,
        followUp: FOLLOW_UPS[0]!,
        afterRan: true,
      });
    }

    let cellSeq = 0;

    type MatrixAgentOptions = {
      gate: Gate;
      real: Real;
      afterRan?: boolean;
      /** What `run` does before its real call, on the first turn only. */
      prelude: Prelude;
      /** The history the app loads for a run that starts after the held turn. */
      history?: UIMessage[];
    };

    /** The agent: the gate where `gate` says, and every executed call counted. */
    function buildMatrixAgent(id: string, opts: MatrixAgentOptions) {
      const { gate, real, prelude } = opts;
      const uiMessages: UIMessage[][] = [];
      const executed = {
        deleteFile: [] as unknown[],
        lookup: [] as unknown[],
        readNote: [] as unknown[],
      };
      let modelCalls = 0;
      let runs = 0;
      let firstTurnRuns = 0;
      let swallowed = 0;
      const laterErrors: string[] = [];
      const laterExecuted: unknown[] = [];
      const model = new MockLanguageModelV3({
        doStream: async () => {
          modelCalls++;
          return { stream: simulateReadableStream({ chunks: textStep("Done.") }) };
        },
      });
      const deleteGate =
        gate === "schema" || gate === "agent-tools" ? true : gate === "fn" ? FN_GATE : undefined;
      const chatTools = {
        deleteFile: tool({
          ...deleteFileSchema(deleteGate),
          execute: async (input) => {
            executed.deleteFile.push(input);
            return { deleted: true };
          },
        }),
        lookup: tool({
          ...lookupSchema,
          execute: async (input) => {
            executed.lookup.push(input);
            return { found: true };
          },
        }),
        readNote: tool({
          description: "Read a note.",
          inputSchema: z.object({ id: z.string() }),
          execute: async (input) => {
            executed.readNote.push(input);
            return { text: "note" };
          },
        }),
      };
      const toolApproval =
        gate === "ta-user"
          ? { deleteFile: "user-approval" }
          : gate === "ta-fn"
            ? {
                deleteFile: (input: { path: string }) =>
                  FN_GATE(input) ? "user-approval" : "approved",
              }
            : undefined;
      // `agent-tools` gives the tools to `chat.agent({ tools })`; every other gate gives them to
      // `run`'s call, where `chat.agent({ tools })` has none.
      const viaOption = gate === "agent-tools";
      let turnsStarted = 0;
      const onTurnStart = async () => {
        turnsStarted++;
      };

      const agent = chat.agent({
        id,
        ...(viaOption ? { tools: chatTools as never } : {}),
        ...(opts.history ? { hydrateMessages: async () => opts.history as UIMessage[] } : {}),
        onTurnStart,
        onTurnComplete: async ({ uiMessages: ui }) => {
          uiMessages.push(ui as UIMessage[]);
        },
        run: async ({ messages, signal, streamText }) => {
          // The prelude belongs to the turn that hands the step over; the answer turn does its real
          // call alone (two calls over the same history would each run an approved call, which is
          // the AI SDK's own behaviour and not Head Start's).
          const first = turnsStarted === 1;
          runs++;
          if (first) firstTurnRuns++;
          const realCall = () =>
            real === "bound"
              ? streamText({
                  model,
                  system: "You are a helpful assistant.",
                  messages,
                  ...(viaOption ? {} : { tools: chatTools }),
                  stopWhen: stepCountIs(10),
                  abortSignal: signal,
                  ...(toolApproval ? { toolApproval: toolApproval as never } : {}),
                } as never)
              : aiStreamText({
                  ...chat.toStreamTextOptions({ tools: chatTools as never }),
                  model,
                  messages,
                  stopWhen: stepCountIs(10),
                  abortSignal: signal,
                } as never);
          if (first && prelude === "prompt") {
            const title = streamText({
              model: new MockLanguageModelV3({
                doStream: async () => ({
                  stream: simulateReadableStream({ chunks: textStep("Title") }),
                }),
              }),
              prompt: "Title this chat",
              abortSignal: signal,
            } as never);
            await title.text;
          } else if (first && prelude === "narrowed") {
            const narrowed = streamText({
              model: new MockLanguageModelV3({
                doStream: async () => ({
                  stream: simulateReadableStream({ chunks: textStep("Narrow") }),
                }),
              }),
              messages,
              tools: { lookup: chatTools.lookup },
              abortSignal: signal,
            } as never);
            try {
              await narrowed.text;
            } catch {
              // The AI SDK has no tool for the approved call: whatever it does is not under test.
            }
          } else if (first && prelude === "two-calls") {
            // Both calls carry the step. The first one's hold is swallowed, so the second decides
            // again; when the first is let through it is consumed, and the second is still `run`'s
            // real call.
            try {
              await realCall().text;
            } catch {
              swallowed++;
            }
          }
          if (first && opts.afterRan) {
            const result = realCall();
            try {
              // A tool set of its own that gates the call, over the same history.
              streamText({
                model,
                messages,
                tools: {
                  deleteFile: tool({
                    ...deleteFileSchema(true),
                    execute: async (input) => {
                      laterExecuted.push(input);
                      return {};
                    },
                  }),
                },
                abortSignal: signal,
              } as never);
            } catch (error) {
              laterErrors.push((error as Error).name);
            }
            return result;
          }
          return realCall();
        },
      });
      return {
        agent,
        laterErrors: () => laterErrors,
        laterExecuted: () => laterExecuted,
        executed,
        uiMessages,
        modelCalls: () => modelCalls,
        runs: () => runs,
        firstTurnRuns: () => firstTurnRuns,
        swallowed: () => swallowed,
      };
    }

    const routeToolsFor = (gate: Gate, shape: Shape): ToolSet => {
      const routeDeleteGate = gate === "schema" || gate === "route" ? true : undefined;
      const tools: Record<string, unknown> = {
        deleteFile: tool(deleteFileSchema(routeDeleteGate) as never),
      };
      if (shape === "mixed") {
        tools.readNote = tool({
          description: "Read a note.",
          inputSchema: z.object({ id: z.string() }),
        } as never);
        // The route runs this one itself.
        tools.lookup = tool({
          ...lookupSchema,
          execute: async () => ({ found: "route" }),
        } as never);
      }
      return tools as ToolSet;
    };

    /** The route's step 1, then the agent's first run on its partial. */
    async function matrixHandOver(n: number, cell: Cell) {
      const chatId = `head-start-matrix-${n}`;
      const routeCalls =
        cell.shape === "single" ? [DELETE_CALL] : [RAN_CALL, READ_CALL, DELETE_CALL];
      const { browserChunks, handover } = await runHeadStartRoute({
        chatId,
        routeTools: routeToolsFor(cell.gate, cell.shape),
        routeCalls,
        ...(cell.shape === "mixed" ? { routeToolApproval: { lookup: "approved" } } : {}),
      });
      global.fetch = originalFetch;
      const built = buildMatrixAgent(`head-start-matrix.${n}`, cell);
      const harness = mockChatAgent(built.agent, {
        chatId,
        mode: "handover-prepare",
        headStartMessages: [userMessage],
      });
      const turn = await harness.sendHandover({
        partialAssistantMessage: handover.partialAssistantMessage,
        messageId: handover.messageId,
        isFinal: handover.isFinal,
      });
      return { ...built, chatId, harness, turn, handover, browserChunks };
    }

    it.each(openCells.map((cell) => [cell.name, cell] as const))("%s", async (_name, cell) => {
      const held = await matrixHandOver(cellSeq++, cell);
      const mixed = cell.shape === "mixed";
      try {
        const chunks = held.turn.chunks;
        expect(reportedErrors(chunks)).toEqual([]);
        // 6. Nothing needs asking.
        expect(
          [...approvalRequests(held.browserChunks), ...approvalRequests(chunks)].filter(
            (r) => !r.isAutomatic
          )
        ).toEqual([]);
        // 5. Each ungated handed-over call ran once; 4. the route's call never ran here.
        expect(held.executed.deleteFile).toEqual([DELETE_INPUT]);
        expect(held.executed.readNote).toEqual(mixed ? [READ_CALL.input] : []);
        expect(held.executed.lookup).toEqual([]);
        expect(outputsOf(chunks, DELETE_CALL.id)).toHaveLength(1);
        expect(outputsOf(chunks, READ_CALL.id)).toHaveLength(mixed ? 1 : 0);
        expect(outputsOf(chunks, RAN_CALL.id)).toEqual([]);
        // `run` was reached once, whatever it did before its real call, and nothing was held.
        expect(held.firstTurnRuns()).toBe(1);
        expect(held.swallowed()).toBe(0);
        // A later bound call that replays the step with a gated tool throws, and that tool's own
        // executor never runs: every executor is counted, not only the first set's.
        expect(held.laterErrors()).toEqual(cell.afterRan ? [REPLAY_ERROR] : []);
        expect(held.laterExecuted()).toEqual([]);
      } finally {
        await held.harness.close();
      }
    });

    it.each(cells.map((cell) => [cell.name, cell] as const))("%s", async (_name, cell) => {
      const n = cellSeq++;
      const mixed = cell.shape === "mixed";
      // The calls that need asking: every handed-over call without a result (the route ran RAN).
      const asking = mixed ? [READ_CALL, DELETE_CALL] : [DELETE_CALL];
      const held = await matrixHandOver(n, cell);
      let saved: UIMessage[] | undefined;
      let wire: UIMessage | undefined;
      let live: { chunks: Chunk[] } | undefined;
      const deleteApproved = cell.followUp.answer === "approve";
      const decisions: Record<string, boolean> = {
        [DELETE_CALL.id]: deleteApproved,
        ...(mixed ? { [READ_CALL.id]: true } : {}),
      };
      try {
        // 6. The held turn asks about exactly the calls that need asking, each once, across what
        // the route and the agent sent.
        expect(errorChunks(held.turn.chunks)).toEqual([]);
        expect(toolErrors(held.turn.chunks)).toEqual([]);
        const requests = [
          ...approvalRequests(held.browserChunks),
          ...approvalRequests(held.turn.chunks),
        ];
        // AI SDK 7 also streams the request the route's own `toolApproval` answered itself for the
        // call it ran: that one asks nobody.
        const automatic = requests.filter((r) => r.isAutomatic);
        const asked = requests.filter((r) => !r.isAutomatic);
        expect(automatic.map((r) => r.toolCallId)).toEqual(mixed && AI_SDK_7 ? [RAN_CALL.id] : []);
        expect(asked.map((r) => r.toolCallId).sort()).toEqual(asking.map((c) => c.id).sort());
        expect(new Set(requests.map((r) => r.approvalId)).size).toBe(requests.length);
        // 1 and 4. Nothing ran on the agent, and the model was never called.
        expect(held.executed).toEqual({ deleteFile: [], lookup: [], readNote: [] });
        expect(held.modelCalls()).toBe(0);
        // `run` was reached on the first turn exactly when the hold is decided in it: the gates
        // held at the splice end the turn before `run`, so a prelude over-holding (or `run` never
        // reached for a gate decided in it) shows here. `two-calls` swallows its first call's hold.
        const heldAtSplice = ["schema", "route", "agent-tools"].includes(cell.gate);
        expect(held.firstTurnRuns()).toBe(heldAtSplice ? 0 : 1);
        expect(held.swallowed()).toBe(!heldAtSplice && cell.prelude === "two-calls" ? 1 : 0);
        expect(held.uiMessages).toHaveLength(1);
        for (const call of asking) {
          expect(toolPartsOf(held.uiMessages[0], `tool-${call.name}`)).toMatchObject([
            { state: "approval-requested" },
          ]);
        }
        if (mixed) {
          // Saved as `main` saves a call the step holds: the route's own result is not converted twice.
          const savedRan = toolPartsOf(held.uiMessages[0], "tool-lookup");
          expect(savedRan).toMatchObject([{ state: "input-available" }]);
          expect(savedRan[0]).not.toHaveProperty("output");
        }
        saved = held.uiMessages[0]!;

        if (cell.followUp.when === "live") {
          const answered = answerInBrowser(
            await foldBrowserMessage(held.browserChunks, held.turn.chunks),
            decisions
          );
          live = await held.harness.sendMessage(answered.wire);
        } else {
          wire = answerInBrowser(saved.at(-1)!, decisions).wire;
        }
      } finally {
        await held.harness.close();
      }

      // The answer arrives on this run (live) or on a later run that loads the saved message.
      let after: { executed: typeof held.executed; chunks: Chunk[] };
      if (live) {
        after = { executed: held.executed, chunks: live.chunks };
      } else {
        const later = buildMatrixAgent(`head-start-matrix.${n}-later`, {
          ...cell,
          prelude: "none",
          history: saved,
        });
        const harness = mockChatAgent(later.agent, { chatId: held.chatId, mode: "continuation" });
        try {
          const answer = await harness.sendMessage(wire!);
          after = { executed: later.executed, chunks: answer.chunks };
        } finally {
          await harness.close();
        }
        // The held run still ran nothing.
        expect(held.executed).toEqual({ deleteFile: [], lookup: [], readNote: [] });
      }

      expect(reportedErrors(after.chunks)).toEqual([]);
      // 2 and 3. An approved call ran once, a denied one never; 4. the route's call never ran here.
      expect(after.executed.deleteFile).toEqual(deleteApproved ? [DELETE_INPUT] : []);
      expect(outputsOf(after.chunks, DELETE_CALL.id)).toHaveLength(deleteApproved ? 1 : 0);
      expect(
        after.chunks.filter(
          (c) => c.toolCallId === DELETE_CALL.id && c.type === "tool-output-denied"
        )
      ).toHaveLength(deleteApproved ? 0 : 1);
      // 5. The ungated call the step also held runs once, once the user approved it.
      expect(after.executed.readNote).toEqual(mixed ? [READ_CALL.input] : []);
      expect(outputsOf(after.chunks, READ_CALL.id)).toHaveLength(mixed ? 1 : 0);
      // 4.
      expect(after.executed.lookup).toEqual([]);
      expect(outputsOf(after.chunks, RAN_CALL.id)).toEqual([]);
    });
  });

  describe("custom agents (chat.customAgent and chat.createSession) consume the handover", () => {
    const calls = [LOOKUP_CALL, DELETE_CALL];
    type Backend = "customAgent" | "createSession" | "applyHandover";
    type CustomOptions = {
      /** `needsApproval` on the agent's `deleteFile` tool. */
      gate?: unknown;
      /** AI SDK 7's `toolApproval`, given to the agent's `streamText` and to the handover. */
      toolApproval?: unknown;
      /** Whether the loop passes its rules to the handover (`consumeHandover({ tools })`). */
      holdOnApproval?: boolean;
      /** The history the loop seeds itself (an app's store), instead of the payload's. */
      history?: UIMessage[];
    };

    /** A hand-rolled backend with the loops the docs show, over one tool set. */
    function buildCustom(id: string, backend: Backend, o: CustomOptions = {}) {
      const deleteCalls: unknown[] = [];
      const lookupCalls: unknown[] = [];
      const saved: UIMessage[][] = [];
      /** What the loop was told about the handover: `turn.handover`, or `held` from the accumulator. */
      const handovers: unknown[] = [];
      let modelCalls = 0;
      const tools = {
        deleteFile: tool({
          ...deleteFileSchema(o.gate),
          execute: async (input) => {
            deleteCalls.push(input);
            return { deleted: true };
          },
        }),
        lookup: tool({
          ...lookupSchema,
          execute: async (input) => {
            lookupCalls.push(input);
            return { found: true };
          },
        }),
      };
      const model = new MockLanguageModelV3({
        doStream: async () => {
          modelCalls++;
          return { stream: simulateReadableStream({ chunks: textStep("Done.") }) };
        },
      });
      const run = (messages: unknown, abortSignal: AbortSignal) =>
        aiStreamText({
          model,
          messages,
          tools,
          stopWhen: stepCountIs(10),
          abortSignal,
          ...(o.toolApproval === undefined ? {} : { toolApproval: o.toolApproval as never }),
        } as never);
      const handoverOptions =
        o.holdOnApproval === false
          ? {}
          : {
              tools: tools as never,
              ...(o.toolApproval === undefined ? {} : { toolApproval: o.toolApproval }),
            };

      const agent =
        backend === "createSession"
          ? chat.customAgent({
              id,
              run: async (payload, { signal }) => {
                const session = chat.createSession(payload, { signal, ...handoverOptions });
                for await (const turn of session) {
                  handovers.push(turn.handover);
                  const result = turn.handover?.isFinal
                    ? undefined
                    : run(turn.messages, turn.signal);
                  await turn.complete(result);
                  saved.push([...turn.uiMessages]);
                }
              },
            })
          : chat.customAgent({
              id,
              run: async (payload, { signal }) => {
                const conversation = new chat.MessageAccumulator();
                let current = payload;
                for (let turn = 0; turn < 10; turn++) {
                  if (turn === 0 && current.trigger === "handover-prepare") {
                    let isFinal: boolean;
                    if (backend === "applyHandover") {
                      const handover = await chat.waitForHandover({ payload: current });
                      if (!handover || handover.kind === "handover-skip") return;
                      await conversation.setMessages(
                        o.history ?? (current.headStartMessages as UIMessage[])
                      );
                      const held = conversation.applyHandover(handover, handoverOptions);
                      handovers.push(held);
                      if (held) await chat.writeHandoverApprovals(held);
                      isFinal = handover.isFinal || held !== undefined;
                    } else {
                      const consumed = await conversation.consumeHandover({
                        payload: current,
                        ...handoverOptions,
                      });
                      if (consumed.skipped) return;
                      handovers.push(consumed);
                      isFinal = consumed.isFinal;
                    }
                    if (!isFinal) {
                      const { message } = await chat.pipeAndCapture(
                        run(conversation.modelMessages, signal),
                        { originalMessages: conversation.uiMessages }
                      );
                      if (message) await conversation.addResponse(message);
                    }
                  } else {
                    const messages = await conversation.addIncoming(
                      current.message ? [current.message] : [],
                      current.trigger,
                      turn
                    );
                    const { message } = await chat.pipeAndCapture(run(messages, signal), {
                      originalMessages: conversation.uiMessages,
                    });
                    if (message) await conversation.addResponse(message);
                  }
                  saved.push([...conversation.uiMessages]);
                  await chat.writeTurnComplete();
                  const next = await chat.messages.waitWithIdleTimeout({
                    idleTimeoutInSeconds: 60,
                    timeout: "1h",
                    spanName: "waiting for next message",
                  });
                  if (!next.ok) break;
                  current = next.output;
                }
              },
            });
      return {
        agent,
        deleteCalls,
        lookupCalls,
        saved,
        handovers,
        modelCalls: () => modelCalls,
      };
    }

    /** A case name as an id part, so two cases never share a chat. */
    const slug = (name: string) => name.replace(/[^a-z0-9]+/gi, "-").toLowerCase();

    /** Runs the real route for the first message, then hands its partial to the custom agent. */
    async function handOverCustom(
      name: string,
      backend: Backend,
      setup: {
        routeGate?: unknown;
        routeCalls?: RouteCall[];
        /** Replaces the route's schema-only tools, for a route whose own tool runs. */
        routeTools?: ToolSet;
        routeToolApproval?: unknown;
        agent?: CustomOptions;
        /** The reply the app's history already holds under the handover id (a retried run). */
        storedParts?: unknown[];
      }
    ) {
      const chatId = `head-start-approval-custom-${name}`;
      const routeCalls = setup.routeCalls ?? calls;
      const { browserChunks, handover } = await runHeadStartRoute({
        chatId,
        routeTools: setup.routeTools ?? routeSchemaTools(routeCalls, setup.routeGate),
        routeCalls,
        routeToolApproval: setup.routeToolApproval,
      });
      global.fetch = originalFetch;
      const built = buildCustom(`head-start-approval.custom.${name}`, backend, {
        ...setup.agent,
        ...(setup.storedParts
          ? {
              history: [
                userMessage,
                { id: handover.messageId, role: "assistant", parts: setup.storedParts },
              ] as UIMessage[],
            }
          : {}),
      });
      const harness = mockChatAgent(built.agent, {
        chatId,
        mode: "handover-prepare",
        headStartMessages: [userMessage],
      });
      const turn = await harness.sendHandover({
        partialAssistantMessage: handover.partialAssistantMessage,
        messageId: handover.messageId,
        isFinal: handover.isFinal,
      });
      return { ...built, harness, turn, handover, browserChunks };
    }

    /** Answers the held message the way the browser does, and sends what `useChat` would send. */
    const answerHeld = async (
      run: Awaited<ReturnType<typeof handOverCustom>>,
      decisions: Record<string, boolean>
    ) => {
      const answered = answerInBrowser(
        await foldBrowserMessage(run.browserChunks, run.turn.chunks),
        decisions
      );
      expect(answered.autoSends).toBe(true);
      return run.harness.sendMessage(answered.wire);
    };

    /** A stored reply whose calls the user approved, with no results yet. */
    const ANSWERED_PARTS = [
      { type: "text", text: "Looking." },
      ...[LOOKUP_CALL, DELETE_CALL].map((c, i) => ({
        type: `tool-${c.name}`,
        toolCallId: c.id,
        state: "approval-responded",
        input: c.input,
        approval: { id: `user-approval-${i}`, approved: true },
      })),
    ] as unknown[];

    describe.each(["customAgent", "createSession", "applyHandover"] as const)("%s", (backend) => {
      // Catches: a custom agent running a handed-over call its own tool gates as soon as it takes
      // over (the route approved it on the user's behalf), because only chat.agent held the step.
      it("holds the step and asks about every call, running nothing", async () => {
        const run = await handOverCustom("hold", backend, {
          agent: { gate: true },
        });
        try {
          expect(errorChunks(run.turn.chunks)).toEqual([]);
          expect(toolErrors(run.turn.chunks)).toEqual([]);
          const asked = approvalRequests(run.turn.chunks);
          expect(asked.map((r) => r.toolCallId).sort()).toEqual(calls.map((c) => c.id).sort());
          for (const request of asked) expect(request.approvalId).toMatch(/^handover-asked-/);
          expect(run.deleteCalls).toEqual([]);
          expect(run.lookupCalls).toEqual([]);
          expect(run.modelCalls()).toBe(0);
          // The loop is told the step is held, in the shape each entry point documents.
          if (backend === "createSession") {
            expect(run.handovers).toEqual([{ isFinal: true, held: true }]);
          } else if (backend === "customAgent") {
            expect(run.handovers).toEqual([{ isFinal: true, skipped: false, held: true }]);
          } else {
            expect(run.handovers).toEqual([
              {
                messageId: run.handover.messageId,
                asked: calls.map((c) => ({
                  toolCallId: c.id,
                  approvalId: expect.stringMatching(/^handover-asked-/),
                })),
              },
            ]);
          }
          // createSession saves after `complete()` returns, which is after the turn-complete.
          await vi.waitFor(() => expect(run.saved).toHaveLength(1));
          for (const call of calls) {
            expect(toolPartsOf(run.saved[0], `tool-${call.name}`)).toMatchObject([
              { state: "approval-requested" },
            ]);
          }
        } finally {
          await run.harness.close();
        }
      });

      // Catches: the approved calls not running on the next turn (or a denied one running).
      it.each([
        ["approving both runs each exactly once", { lookup: true, delete: true }, 1, 1],
        ["denying the gated call runs only the other", { lookup: true, delete: false }, 1, 0],
        ["denying both runs nothing", { lookup: false, delete: false }, 0, 0],
      ] as const)("%s", async (_name, answers, lookups, deletes) => {
        const run = await handOverCustom(`answer-${answers.lookup}-${answers.delete}`, backend, {
          agent: { gate: true },
        });
        try {
          const answer = await answerHeld(run, {
            [LOOKUP_CALL.id]: answers.lookup,
            [DELETE_CALL.id]: answers.delete,
          });
          expect(errorChunks(answer.chunks)).toEqual([]);
          expect(run.lookupCalls).toHaveLength(lookups);
          expect(run.deleteCalls).toHaveLength(deletes);
          expect(run.modelCalls()).toBe(1);
          // Step 2 joins the held message: one assistant message under the handover id.
          const assistants = run.saved.at(-1)!.filter((m) => m.role === "assistant");
          expect(assistants.map((m) => m.id)).toEqual([run.handover.messageId]);
        } finally {
          await run.harness.close();
        }
      });

      // Catches: the turn carrying the user's answers streaming into a fresh assistant message
      // that holds no tool calls, so the approved tool's output has nothing to attach to (AI SDK
      // 6.0.116 throws "No tool invocation found") and the reply lands under a new id, not the
      // held message's.
      it.each([
        [
          "approving both",
          { lookup: true, delete: true },
          ["output-available", "output-available"],
        ],
        [
          "denying the gated call",
          { lookup: true, delete: false },
          ["output-available", "output-denied"],
        ],
      ] as const)(
        "%s continues the held message with its output and step 2",
        async (_n, answers, states) => {
          const run = await handOverCustom(
            `continue-${answers.lookup}-${answers.delete}`,
            backend,
            {
              agent: { gate: true },
            }
          );
          try {
            const answered = answerInBrowser(
              await foldBrowserMessage(run.browserChunks, run.turn.chunks),
              { [LOOKUP_CALL.id]: answers.lookup, [DELETE_CALL.id]: answers.delete }
            );
            const answer = await run.harness.sendMessage(answered.wire);
            expect(reportedErrors(answer.chunks)).toEqual([]);
            if (answers.lookup) expect(outputsOf(answer.chunks, LOOKUP_CALL.id)).toHaveLength(1);
            if (answers.delete) expect(outputsOf(answer.chunks, DELETE_CALL.id)).toHaveLength(1);
            expect(answer.chunks.some((c) => c.type === "text-delta")).toBe(true);
            // The second saved snapshot is the approval turn's; the first already has the held id.
            await vi.waitFor(() => expect(run.saved).toHaveLength(2));
            const saved = run.saved[1]!;
            expect(saved.filter((m) => m.role === "assistant").map((m) => m.id)).toEqual([
              run.handover.messageId,
            ]);
            expect(saved.at(-1)!.parts.some((p) => p.type === "text" && p.text === "Done.")).toBe(
              true
            );
            // Folded in the browser over the answered message, the states land on the original one.
            const folded = await foldBrowserMessage(
              run.browserChunks,
              run.turn.chunks,
              answer.chunks
            );
            expect(folded.id).toBe(run.handover.messageId);
            expect(
              [LOOKUP_CALL, DELETE_CALL].map(
                (c) => toolPartsOf([folded], `tool-${c.name}`)[0]?.state
              )
            ).toEqual(states);
          } finally {
            await run.harness.close();
          }
        }
      );

      // Catches: a custom agent asking again, or running nothing, for a call the route's own step 1
      // already asked about (the route's request must stand, with no second request from the agent).
      it("holds on the route's own request and adds none", async () => {
        const run = await handOverCustom("route-asked", backend, {
          routeGate: true,
          routeCalls: [DELETE_CALL],
          agent: { gate: true },
        });
        try {
          expect(approvalRequests(run.browserChunks)).toHaveLength(1);
          expect(approvalRequests(run.turn.chunks)).toHaveLength(0);
          expect(run.deleteCalls).toEqual([]);
          expect(run.modelCalls()).toBe(0);
          const answer = await answerHeld(run, { [DELETE_CALL.id]: true });
          expect(errorChunks(answer.chunks)).toEqual([]);
          expect(run.deleteCalls).toEqual([DELETE_INPUT]);
        } finally {
          await run.harness.close();
        }
      });

      // Catches: the hold leaking onto a step no tool gates, or a function rule being evaluated
      // here, where the context it reads is not known. A function holds whatever it would answer.
      it.each([
        ["an ungated step runs", undefined, false],
        ["needsApproval false runs", false, false],
        ["a function that answers no holds", () => false, true],
        ["a function that answers no later holds", async () => false, true],
        ["a function that answers yes later holds", async () => true, true],
        [
          "a function that gates only other input holds",
          ({ path }: { path: string }) => path !== DELETE_INPUT.path,
          true,
        ],
        // Catches: a rule that reads a context only the agent's own streamText has being run
        // without it and answering no, so the call ran unasked. It answers no without a context.
        [
          "a function that reads a context the splice does not have holds",
          (_input: unknown, options: { experimental_context?: { gated?: boolean } }) =>
            options.experimental_context?.gated === true,
          true,
        ],
      ] as const)("%s", async (name, gate, holds) => {
        const run = await handOverCustom(`rule-${slug(name)}`, backend, {
          agent: { gate },
        });
        try {
          expect(run.deleteCalls).toHaveLength(holds ? 0 : 1);
          expect(run.modelCalls()).toBe(holds ? 0 : 1);
          expect(approvalRequests(run.turn.chunks)).toHaveLength(holds ? 2 : 0);
        } finally {
          await run.harness.close();
        }
      });

      // Catches: a toolApproval the custom agent gives its own streamText (AI SDK 7) not being
      // read, so a call it gates ran as soon as the agent took over.
      describe.skipIf(!AI_SDK_7)("with AI SDK 7's toolApproval", () => {
        // No tool gates the call itself, except where the status has to win over the tool's own gate.
        it.each([
          ["a user-approval status holds", { deleteFile: "user-approval" }, undefined, true, 0],
          ["a function over every call holds", () => "approved", undefined, true, 0],
          ["a per-tool function holds", { deleteFile: () => "approved" }, undefined, true, 0],
          ["an unknown status holds", { deleteFile: "something-new" }, undefined, true, 0],
          [
            "a not-applicable status lets the call run",
            { deleteFile: "not-applicable" },
            true,
            false,
            1,
          ],
          ["an approved status lets the call run", { deleteFile: "approved" }, true, false, 1],
          // Catches: a denied status being held, which would ask the user about a call the rule already refused.
          ["a denied status runs nothing", { deleteFile: "denied" }, undefined, false, 0],
        ] as const)("%s", async (name, toolApproval, gate, holds, deletes) => {
          const run = await handOverCustom(`approval-${slug(name)}`, backend, {
            agent: { gate, toolApproval },
          });
          try {
            expect(run.deleteCalls).toHaveLength(deletes);
            expect(run.modelCalls()).toBe(holds ? 0 : 1);
            expect(approvalRequests(run.turn.chunks)).toHaveLength(holds ? 2 : 0);
          } finally {
            await run.harness.close();
          }
        });
      });

      // Catches: a custom agent saving a call the route already ran (its `toolApproval` approved it,
      // and the partial carries the result) as an approved response with no result, so the call ran
      // a second time on the agent once the held call was answered. It is saved `input-available`.
      it.skipIf(!AI_SDK_7)("saves a call the route already ran as input-available", async () => {
        const routeRan: unknown[] = [];
        const run = await handOverCustom("route-ran", backend, {
          routeTools: {
            lookup: tool({
              ...lookupSchema,
              execute: async (input: unknown) => {
                routeRan.push(input);
                return { found: "route" };
              },
            }),
            deleteFile: tool(deleteFileSchema(undefined) as never),
          } as ToolSet,
          routeToolApproval: { lookup: "approved" },
          agent: { gate: true },
        });
        try {
          expect(routeRan).toEqual([LOOKUP_CALL.input]);
          await vi.waitFor(() => expect(run.saved).toHaveLength(1));
          const savedLookup = toolPartsOf(run.saved[0], "tool-lookup");
          expect(savedLookup).toMatchObject([{ state: "input-available" }]);
          expect(savedLookup[0]).not.toHaveProperty("output");
          expect(toolPartsOf(run.saved[0], "tool-deleteFile")).toMatchObject([
            { state: "approval-requested" },
          ]);
          expect(run.lookupCalls).toEqual([]);
          expect(run.deleteCalls).toEqual([]);
        } finally {
          await run.harness.close();
        }
      });

      // Catches: a Head Start route that asked about a call leaving it with no result and no
      // response when the loop passes nothing to the handover, since holding it needs no tool.
      it("holds on the route's own request when the loop passes no rules", async () => {
        const run = await handOverCustom("route-asked-no-rules", backend, {
          routeGate: true,
          routeCalls: [DELETE_CALL],
          agent: { holdOnApproval: false },
        });
        try {
          expect(approvalRequests(run.turn.chunks)).toHaveLength(0);
          expect(run.deleteCalls).toEqual([]);
          expect(run.modelCalls()).toBe(0);
          const answer = await answerHeld(run, { [DELETE_CALL.id]: true });
          expect(errorChunks(answer.chunks)).toEqual([]);
          expect(run.deleteCalls).toEqual([DELETE_INPUT]);
        } finally {
          await run.harness.close();
        }
      });

      // Catches: a replay whose stored reply already holds the user's approvals stalling: the step
      // was marked held with nothing left to ask, so the loop never ran the approved calls.
      // Only a loop that seeds its own history carries tool parts: the client's `headStartMessages` are
      // reduced to text.
      it.skipIf(backend !== "applyHandover")(
        "runs the approved calls of a stored reply the user already answered",
        async () => {
          const run = await handOverCustom("answered-" + backend, backend, {
            agent: { gate: true },
            storedParts: ANSWERED_PARTS,
          });
          try {
            expect(errorChunks(run.turn.chunks)).toEqual([]);
            expect(approvalRequests(run.turn.chunks)).toEqual([]);
            expect(run.deleteCalls).toEqual([DELETE_INPUT]);
            expect(run.lookupCalls).toHaveLength(1);
            expect(run.modelCalls()).toBe(1);
          } finally {
            await run.harness.close();
          }
        }
      );

      // Catches: a loop that is not continued when its stored reply stops at the last tool result
      // with no follow-up step: the model has to run once and no tool may run again.
      it.skipIf(backend !== "applyHandover")(
        "continues a stored reply that stops at the last tool result",
        async () => {
          const run = await handOverCustom("stopped-" + backend, backend, {
            agent: { gate: true },
            storedParts: [
              { type: "text", text: "Looking." },
              {
                type: "tool-lookup",
                toolCallId: LOOKUP_CALL.id,
                state: "output-available",
                input: LOOKUP_CALL.input,
                output: { found: "stored" },
              },
              {
                type: "tool-deleteFile",
                toolCallId: DELETE_CALL.id,
                state: "output-available",
                input: DELETE_INPUT,
                output: { deleted: "stored" },
              },
            ],
          });
          try {
            expect(errorChunks(run.turn.chunks)).toEqual([]);
            expect(approvalRequests(run.turn.chunks)).toEqual([]);
            expect(run.modelCalls()).toBe(1);
            expect(run.deleteCalls).toEqual([]);
            expect(run.lookupCalls).toEqual([]);
          } finally {
            await run.harness.close();
          }
        }
      );

      // Catches: existing custom-agent code changing behaviour. Without `tools` the handover is
      // consumed as before: the pre-approved calls run.
      it("leaves a loop that passes no tools as it was", async () => {
        const run = await handOverCustom("no-tools", backend, {
          agent: { gate: true, holdOnApproval: false },
        });
        try {
          expect(approvalRequests(run.turn.chunks)).toHaveLength(0);
          expect(run.deleteCalls).toEqual([DELETE_INPUT]);
          expect(run.modelCalls()).toBe(1);
        } finally {
          await run.harness.close();
        }
      });
    });

    // Catches: a step the user has to answer for being let through when the hydrated chain already
    // carries the handed-over message (a retried run), because only a freshly spliced step held.
    it("holds a step whose partial the hydrated chain already carries", async () => {
      const accumulator = new chat.MessageAccumulator();
      await accumulator.setMessages([
        userMessage,
        { id: "msg-handed-over", role: "assistant", parts: [{ type: "text", text: "Looking." }] },
      ] as UIMessage[]);
      const partial = [
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: DELETE_CALL.id,
              toolName: "deleteFile",
              input: DELETE_INPUT,
            },
            {
              type: "tool-approval-request",
              toolCallId: DELETE_CALL.id,
              approvalId: "handover-approval-0",
            },
          ],
        },
        {
          role: "tool",
          content: [
            { type: "tool-approval-response", approvalId: "handover-approval-0", approved: true },
          ],
        },
      ] as ModelMessage[];
      const held = accumulator.applyHandover(
        { partialAssistantMessage: partial, messageId: "msg-handed-over" },
        { tools: { deleteFile: tool({ ...deleteFileSchema(true) }) } as never }
      );
      expect(held).toEqual({
        messageId: "msg-handed-over",
        asked: [
          { toolCallId: DELETE_CALL.id, approvalId: expect.stringMatching(/^handover-asked-/) },
        ],
      });
    });

    // Catches: the held requests being returned for a message the hydrated chain already carries
    // while the stored message never got the pending call, so the user's answer matched no stored
    // approval request and addIncoming dropped it (the held call then never ran).
    it.each([
      [
        "text only",
        [{ type: "text", text: "Looking." }],
        ["approval-requested", "approval-requested"],
      ],
      [
        "the calls stored as pending",
        [
          { type: "text", text: "Looking." },
          {
            type: "tool-lookup",
            toolCallId: LOOKUP_CALL.id,
            state: "input-available",
            input: LOOKUP_CALL.input,
          },
          {
            type: "tool-deleteFile",
            toolCallId: DELETE_CALL.id,
            state: "input-available",
            input: DELETE_INPUT,
          },
        ],
        ["approval-requested", "approval-requested"],
      ],
      // A result the stored message already carries is not regressed, and the held call asks once.
      [
        "a call already finished",
        [
          {
            type: "tool-lookup",
            toolCallId: LOOKUP_CALL.id,
            state: "output-available",
            input: LOOKUP_CALL.input,
            output: { found: true },
          },
          {
            type: "tool-deleteFile",
            toolCallId: DELETE_CALL.id,
            state: "approval-requested",
            input: DELETE_INPUT,
            approval: { id: "handover-asked-stale" },
          },
        ],
        ["output-available", "approval-requested"],
      ],
    ] as const)(
      "keeps the held call answerable when the hydrated chain has it (%s)",
      async (_name, storedParts, expectedStates) => {
        const accumulator = new chat.MessageAccumulator();
        await accumulator.setMessages([
          userMessage,
          { id: "msg-handed-over", role: "assistant", parts: storedParts },
        ] as unknown as UIMessage[]);
        // The route's step 1 as it hands it over: each call approved on the user's behalf.
        const partial = [
          {
            role: "assistant",
            content: [
              { type: "text", text: "Looking." },
              ...[LOOKUP_CALL, DELETE_CALL].flatMap((c, i) => [
                { type: "tool-call", toolCallId: c.id, toolName: c.name, input: c.input },
                {
                  type: "tool-approval-request",
                  toolCallId: c.id,
                  approvalId: `handover-approval-${i}`,
                },
              ]),
            ],
          },
          {
            role: "tool",
            content: [0, 1].map((i) => ({
              type: "tool-approval-response",
              approvalId: `handover-approval-${i}`,
              approved: true,
            })),
          },
        ] as ModelMessage[];
        const held = accumulator.applyHandover(
          { partialAssistantMessage: partial, messageId: "msg-handed-over" },
          {
            tools: {
              deleteFile: tool({ ...deleteFileSchema(true) }),
              lookup: tool({ ...lookupSchema }),
            } as never,
          }
        );
        const asked = held!.asked.find((a) => a.toolCallId === DELETE_CALL.id)!;
        const stored = accumulator.uiMessages.filter((m) => m.role === "assistant");
        expect(stored.map((m) => m.id)).toEqual(["msg-handed-over"]);
        // One part per call, and a result the stored message already has is not regressed.
        expect(
          [LOOKUP_CALL, DELETE_CALL].map((c) =>
            toolPartsOf(stored, `tool-${c.name}`).map((p) => p.state)
          )
        ).toEqual(expectedStates.map((state) => [state]));

        // What the browser sends for the user's answer, slimmed the way the transport slims it.
        const model = await accumulator.addIncoming(
          [
            {
              id: "msg-handed-over",
              role: "assistant",
              parts: [
                {
                  type: "tool-deleteFile",
                  toolCallId: DELETE_CALL.id,
                  state: "approval-responded",
                  approval: { id: asked.approvalId, approved: true },
                },
              ],
            },
          ] as unknown as UIMessage[],
          "submit-message",
          1
        );
        const answered = toolPartsOf(accumulator.uiMessages, "tool-deleteFile");
        expect(answered).toMatchObject([
          { state: "approval-responded", approval: { id: asked.approvalId, approved: true } },
        ]);
        const responses = model
          .flatMap((m) => (Array.isArray(m.content) ? (m.content as { type: string }[]) : []))
          .filter((p) => p.type === "tool-approval-response");
        expect(responses).toMatchObject([{ approvalId: asked.approvalId, approved: true }]);
      }
    );

    describe("a hydrated chain that already stores some of the held step", () => {
      const finishedLookup = {
        type: "tool-lookup",
        toolCallId: LOOKUP_CALL.id,
        state: "output-available",
        input: LOOKUP_CALL.input,
        output: { found: true },
      };
      const gatedTools = () =>
        ({
          deleteFile: tool({ ...deleteFileSchema(true) }),
          lookup: tool({ ...lookupSchema }),
        }) as never;

      /**
       * Runs the real route, then applies its handover over a stored copy of the reply, and folds
       * what the held turn writes onto what the route streamed: the browser never has the stored
       * copy, only the route's stream and the held turn's chunks.
       */
      async function applyOverStored(storedParts: unknown[]) {
        const { browserChunks, handover } = await runHeadStartRoute({
          chatId: "head-start-approval-stored-fold",
          routeTools: routeSchemaTools(calls),
          routeCalls: calls,
        });
        global.fetch = originalFetch;
        const stored = {
          id: handover.messageId,
          role: "assistant",
          parts: storedParts,
        } as unknown as UIMessage;
        const accumulator = new chat.MessageAccumulator();
        await accumulator.setMessages([userMessage, stored]);
        const held = accumulator.applyHandover(
          {
            partialAssistantMessage: handover.partialAssistantMessage as ModelMessage[],
            messageId: handover.messageId,
          },
          { tools: gatedTools() }
        );
        const browser = await foldBrowserMessage(
          browserChunks,
          held ? (heldApprovalChunks(held.messageId, held.asked, held.settled) as Chunk[]) : []
        );
        return { held, browser, accumulator };
      }

      // Catches: the held step asking the user about a call the stored message already finished,
      // which put the browser's finished call back to awaiting approval (and re-asked the user).
      it("asks only about the call that is still waiting", async () => {
        const { held, browser } = await applyOverStored([
          finishedLookup,
          {
            type: "tool-deleteFile",
            toolCallId: DELETE_CALL.id,
            state: "approval-requested",
            input: DELETE_INPUT,
            approval: { id: "handover-asked-1" },
          },
        ]);
        expect(held!.asked.map((a) => a.toolCallId)).toEqual([DELETE_CALL.id]);
        expect(
          [LOOKUP_CALL, DELETE_CALL].map((c) => toolPartsOf([browser], `tool-${c.name}`)[0]?.state)
        ).toEqual(["output-available", "approval-requested"]);
      });

      // Catches: a stored output that was only preliminary (the tool was still streaming) being sent
      // to the browser as the call's final result, without its flag, and the call never run again.
      it("does not send a preliminary stored output as final", async () => {
        const { held, browser } = await applyOverStored([
          { ...finishedLookup, preliminary: true },
          {
            type: "tool-deleteFile",
            toolCallId: DELETE_CALL.id,
            state: "input-available",
            input: DELETE_INPUT,
          },
        ]);
        expect(held!.settled ?? []).toEqual([]);
        // Still waiting: the call is asked about again.
        expect(held!.asked.map((a) => a.toolCallId).sort()).toEqual(
          [LOOKUP_CALL.id, DELETE_CALL.id].sort()
        );
        expect(toolPartsOf([browser], "tool-lookup")).toMatchObject([
          { state: "approval-requested" },
        ]);
      });

      // Catches: a call the user already answered being put back to awaiting approval by the held
      // step (the user was asked a second time for a call they had approved or denied).
      it.each([true, false])(
        "keeps a call the user already answered (approved: %s) and does not ask again",
        async (approved) => {
          const { held, accumulator } = await applyOverStored([
            finishedLookup,
            {
              type: "tool-deleteFile",
              toolCallId: DELETE_CALL.id,
              state: "approval-responded",
              input: DELETE_INPUT,
              approval: { id: "handover-asked-1", approved },
            },
          ]);
          // Nothing is left awaiting the user, so the step is not held: the approved call runs.
          expect(held).toBeUndefined();
          expect(toolPartsOf(accumulator.uiMessages, "tool-deleteFile")).toMatchObject([
            { state: "approval-responded", approval: { id: "handover-asked-1", approved } },
          ]);
        }
      );
    });
  });

  describe("chat.agent with a hydrated chain that already has the warm reply's message", () => {
    const calls = [LOOKUP_CALL, DELETE_CALL];

    /** Runs the route, then hands its partial to a chat.agent whose history already stores the reply. */
    async function handOverStored(
      name: string,
      storedParts: (reply: { messageId: string; partial: ModelMessage[] }) => unknown[],
      toolsVia: "option" | "streamText" = "option",
      /** `needsApproval` on the route's `deleteFile`, so the route asks about it itself. */
      routeGate?: unknown,
      /** `needsApproval` on the agent's `lookup`. */
      lookupGate?: unknown
    ) {
      const chatId = `head-start-approval-stored-${name}`;
      const { browserChunks, handover } = await runHeadStartRoute({
        chatId,
        routeTools: routeSchemaTools(calls, routeGate),
        routeCalls: calls,
      });
      global.fetch = originalFetch;
      // The app's store: what `hydrateMessages` reads. It is updated once the held turn is saved.
      const history = [
        userMessage,
        {
          id: handover.messageId,
          role: "assistant",
          parts: storedParts({
            messageId: handover.messageId!,
            partial: handover.partialAssistantMessage as ModelMessage[],
          }),
        },
      ] as unknown as UIMessage[];
      const built = buildAgent(`head-start-approval.stored.${name}`, {
        agentGate: true,
        ...(lookupGate === undefined ? {} : { lookupGate }),
        toolsVia,
        history,
      });
      const harness = mockChatAgent(built.agent, {
        chatId,
        mode: "handover-prepare",
        headStartMessages: [userMessage],
      });
      const turn = await harness.sendHandover({
        partialAssistantMessage: handover.partialAssistantMessage,
        messageId: handover.messageId,
        isFinal: handover.isFinal,
      });
      const saveHeldTurn = () => history.splice(0, history.length, ...built.uiMessages[0]!);
      return { ...built, harness, turn, handover, browserChunks, saveHeldTurn };
    }

    // Catches: a hydrated chain that already has the reply keeping its copy without the held calls,
    // so the requests the agent wrote could not be answered (the stored message had no pending
    // call for the answer, which was dropped and the held call never ran).
    it("keeps the held calls answerable when the stored copy has only text", async () => {
      const run = await handOverStored("text", () => [{ type: "text", text: "Looking." }]);
      try {
        expect(errorChunks(run.turn.chunks)).toEqual([]);
        const asked = approvalRequests(run.turn.chunks);
        expect(asked.map((r) => r.toolCallId).sort()).toEqual(calls.map((c) => c.id).sort());
        const answered = answerInBrowser(
          await foldBrowserMessage(run.browserChunks, run.turn.chunks),
          { [LOOKUP_CALL.id]: true, [DELETE_CALL.id]: true }
        );
        run.saveHeldTurn();
        const answer = await run.harness.sendMessage(answered.wire);
        expect(errorChunks(answer.chunks)).toEqual([]);
        expect(run.deleteCalls).toEqual([DELETE_INPUT]);
        expect(run.lookupCalls).toHaveLength(1);
      } finally {
        await run.harness.close();
      }
    });

    // Catches: a bound streamText holding the step (it carries the route's approvals) while the
    // hydrated chain's copy of the reply stays as the route approved it, so the requests the agent
    // wrote could not be answered: the copy was not awaiting them, and the user's answer was dropped.
    it("holds in the bound streamText and keeps the held calls answerable", async () => {
      const run = await handOverStored(
        "bound",
        ({ partial }) => {
          const approvals = readHandoverApprovals(partial);
          return [
            { type: "text", text: "Looking." },
            ...calls.map((c) => ({
              type: `tool-${c.name}`,
              toolCallId: c.id,
              state: "approval-responded",
              input: c.input,
              approval: { id: approvals.requests.get(c.id)![0], approved: true },
            })),
          ];
        },
        "streamText"
      );
      try {
        expect(run.modelCalls()).toBe(0);
        const asked = approvalRequests(run.turn.chunks);
        expect(asked.map((r) => r.toolCallId).sort()).toEqual(calls.map((c) => c.id).sort());
        // The saved reply takes the held form under the one id, the requests it asks about.
        const saved = run.uiMessages[0]!.filter((m) => m.role === "assistant");
        expect(saved.map((m) => m.id)).toEqual([run.handover.messageId]);
        for (const request of asked) {
          const part = toolPartsOf(
            saved,
            `tool-${calls.find((c) => c.id === request.toolCallId)!.name}`
          );
          expect(part).toMatchObject([
            { state: "approval-requested", approval: { id: request.approvalId } },
          ]);
        }
        const answered = answerInBrowser(
          await foldBrowserMessage(run.browserChunks, run.turn.chunks),
          { [LOOKUP_CALL.id]: true, [DELETE_CALL.id]: true }
        );
        run.saveHeldTurn();
        const answer = await run.harness.sendMessage(answered.wire);
        expect(errorChunks(answer.chunks)).toEqual([]);
        expect(run.deleteCalls).toEqual([DELETE_INPUT]);
        expect(run.lookupCalls).toHaveLength(1);
      } finally {
        await run.harness.close();
      }
    });

    // Catches: a replay whose stored reply already holds the user's approvals stalling: the step
    // was marked held with nothing left to ask, so `run` was skipped and nothing progressed.
    it("runs the approved calls of a stored reply the user already answered", async () => {
      const run = await handOverStored("answered", () => [
        { type: "text", text: "Looking." },
        ...[LOOKUP_CALL, DELETE_CALL].map((c, i) => ({
          type: `tool-${c.name}`,
          toolCallId: c.id,
          state: "approval-responded",
          input: c.input,
          approval: { id: `user-approval-${i}`, approved: true },
        })),
      ]);
      try {
        expect(errorChunks(run.turn.chunks)).toEqual([]);
        expect(approvalRequests(run.turn.chunks)).toEqual([]);
        expect(run.deleteCalls).toEqual([DELETE_INPUT]);
        expect(run.lookupCalls).toHaveLength(1);
        expect(run.modelCalls()).toBe(1);
        expect(run.uiMessages[0]!.filter((m) => m.role === "assistant").map((m) => m.id)).toEqual([
          run.handover.messageId,
        ]);
      } finally {
        await run.harness.close();
      }
    });

    // Catches: a stored reply that stops at the last tool result (no follow-up step) ending the turn
    // with no answer: the model has to run once, the reply gets its follow-up under the same id,
    // and no tool runs again.
    it("continues a stored reply that stops at the last tool result", async () => {
      const run = await handOverStored("stopped", () => [
        { type: "text", text: "Looking." },
        {
          type: "tool-lookup",
          toolCallId: LOOKUP_CALL.id,
          state: "output-available",
          input: LOOKUP_CALL.input,
          output: { found: "stored" },
        },
        {
          type: "tool-deleteFile",
          toolCallId: DELETE_CALL.id,
          state: "output-available",
          input: DELETE_INPUT,
          output: { deleted: "stored" },
        },
      ]);
      try {
        expect(errorChunks(run.turn.chunks)).toEqual([]);
        expect(approvalRequests(run.turn.chunks)).toEqual([]);
        expect(run.modelCalls()).toBe(1);
        expect(run.deleteCalls).toEqual([]);
        expect(run.lookupCalls).toEqual([]);
        const saved = run.uiMessages[0]!.filter((m) => m.role === "assistant");
        expect(saved.map((m) => m.id)).toEqual([run.handover.messageId]);
        expect(
          saved[0]!.parts.filter((p) => p.type === "text").map((p) => (p as { text: string }).text)
        ).toEqual(["Looking.", "Done."]);
      } finally {
        await run.harness.close();
      }
    });

    // Catches: a stored decision (an approval, or a denial) with no result, beside a call still
    // waiting, never reaching the browser: no server chunk can move the browser's call to
    // `approval-responded` (and AI SDK 6's predicate rejects `output-denied`), so answering the
    // waiting call never auto-submitted. While the step is held, the decided call is asked again
    // and runs only after the new answer.
    it.each([
      [
        "an approved call",
        { state: "approval-responded", approval: { id: "user-1", approved: true } },
        true,
      ],
      [
        "a denied call",
        { state: "output-denied", approval: { id: "user-1", approved: false } },
        false,
      ],
    ] as const)(
      "asks again about %s the stored copy has a decision for, while another call is waiting",
      async (_name, decided, answer) => {
        const run = await handOverStored("decided-sibling-" + decided.state, () => [
          { type: "text", text: "Looking." },
          { type: "tool-lookup", toolCallId: LOOKUP_CALL.id, input: LOOKUP_CALL.input, ...decided },
          {
            type: "tool-deleteFile",
            toolCallId: DELETE_CALL.id,
            state: "input-available",
            input: DELETE_INPUT,
          },
        ]);
        try {
          expect(
            approvalRequests(run.turn.chunks)
              .map((r) => r.toolCallId)
              .sort()
          ).toEqual([LOOKUP_CALL.id, DELETE_CALL.id].sort());
          const browser = await foldBrowserMessage(run.browserChunks, run.turn.chunks);
          expect(
            [LOOKUP_CALL, DELETE_CALL].map(
              (c) => toolPartsOf([browser], `tool-${c.name}`)[0]?.state
            )
          ).toEqual(["approval-requested", "approval-requested"]);
          // Nothing ran on the stored decision.
          expect(run.lookupCalls).toEqual([]);
          expect(run.deleteCalls).toEqual([]);
          const answered = answerInBrowser(browser, {
            [LOOKUP_CALL.id]: answer,
            [DELETE_CALL.id]: true,
          });
          expect(answered.autoSends).toBe(true);
          run.saveHeldTurn();
          const reply = await run.harness.sendMessage(answered.wire);
          expect(errorChunks(reply.chunks)).toEqual([]);
          expect(run.deleteCalls).toEqual([DELETE_INPUT]);
          expect(run.lookupCalls).toHaveLength(answer ? 1 : 0);
        } finally {
          await run.harness.close();
        }
      }
    );

    // Catches: a call the route already asked about, whose stored copy finished it, staying
    // `approval-requested` in the browser (only the agent's own requests were checked), so the
    // answer to the call still waiting was never sent and the finished call could run again.
    it("sends a finished call the route asked about as finished", async () => {
      const run = await handOverStored(
        "route-asked-finished",
        () => [
          {
            type: "tool-deleteFile",
            toolCallId: DELETE_CALL.id,
            state: "output-available",
            input: DELETE_INPUT,
            output: { deleted: "stored" },
          },
          {
            type: "tool-lookup",
            toolCallId: LOOKUP_CALL.id,
            state: "input-available",
            input: LOOKUP_CALL.input,
          },
        ],
        "option",
        true,
        true
      );
      try {
        // The agent asks about `lookup` only; the route's own request for `deleteFile` is stale.
        expect(approvalRequests(run.turn.chunks).map((r) => r.toolCallId)).toEqual([
          LOOKUP_CALL.id,
        ]);
        const browser = await foldBrowserMessage(run.browserChunks, run.turn.chunks);
        expect(toolPartsOf([browser], "tool-deleteFile")).toMatchObject([
          { state: "output-available", output: { deleted: "stored" } },
        ]);
        const answered = answerInBrowser(browser, { [LOOKUP_CALL.id]: true });
        expect(answered.autoSends).toBe(true);
        run.saveHeldTurn();
        const answer = await run.harness.sendMessage(answered.wire);
        expect(errorChunks(answer.chunks)).toEqual([]);
        expect(run.lookupCalls).toHaveLength(1);
        expect(run.deleteCalls).toEqual([]);
      } finally {
        await run.harness.close();
      }
    });

    // Catches: a stored call that ended in an error reaching the browser as pending, or as finished
    // without its error text.
    it("sends a stored call that ended in an error as failed, with its error text", async () => {
      const run = await handOverStored("finished-error", () => [
        {
          type: "tool-lookup",
          toolCallId: LOOKUP_CALL.id,
          state: "output-error",
          input: LOOKUP_CALL.input,
          errorText: "lookup failed",
        },
        {
          type: "tool-deleteFile",
          toolCallId: DELETE_CALL.id,
          state: "input-available",
          input: DELETE_INPUT,
        },
      ]);
      try {
        const browser = await foldBrowserMessage(run.browserChunks, run.turn.chunks);
        expect(toolPartsOf([browser], "tool-lookup")).toMatchObject([
          { state: "output-error", errorText: "lookup failed" },
        ]);
        expect(answerInBrowser(browser, { [DELETE_CALL.id]: true }).autoSends).toBe(true);
      } finally {
        await run.harness.close();
      }
    });

    // Catches: a call the stored copy finished never reaching the browser. The route streamed it as
    // pending and only the stored copy has its result, so the browser kept it pending and the
    // documented `sendAutomaticallyWhen` never sent the answer to the call still waiting.
    it("asks only about the call that is still waiting when the stored copy finished one", async () => {
      const run = await handOverStored("finished", () => [
        {
          type: "tool-lookup",
          toolCallId: LOOKUP_CALL.id,
          state: "output-available",
          input: LOOKUP_CALL.input,
          output: { found: "stored" },
        },
        {
          type: "tool-deleteFile",
          toolCallId: DELETE_CALL.id,
          state: "input-available",
          input: DELETE_INPUT,
        },
      ]);
      try {
        const asked = approvalRequests(run.turn.chunks);
        expect(asked.map((r) => r.toolCallId)).toEqual([DELETE_CALL.id]);
        // The route plus the held turn, as `useChat` folds them: the finished call is finished.
        const browser = await foldBrowserMessage(run.browserChunks, run.turn.chunks);
        expect(toolPartsOf([browser], "tool-lookup")).toMatchObject([
          { state: "output-available", output: { found: "stored" } },
        ]);
        expect(toolPartsOf([browser], "tool-deleteFile")).toMatchObject([
          { state: "approval-requested" },
        ]);
        // Answering the one request makes the documented predicate send.
        const answered = answerInBrowser(browser, { [DELETE_CALL.id]: true });
        expect(answered.autoSends).toBe(true);
        run.saveHeldTurn();
        const answer = await run.harness.sendMessage(answered.wire);
        expect(errorChunks(answer.chunks)).toEqual([]);
        expect(run.deleteCalls).toEqual([DELETE_INPUT]);
        expect(run.lookupCalls).toEqual([]);
      } finally {
        await run.harness.close();
      }
    });
  });
});
