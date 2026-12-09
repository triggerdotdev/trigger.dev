import {
  type AnyTask,
  type Task,
  accessoryAttributes,
  type ChatSnapshotV1 as CoreChatSnapshotV1,
  type ApiClientConfiguration,
  ApiError,
  apiClientManager,
  canFallbackToLocalPublicToken,
  generateJWT,
  type AppendStreamOptions,
  controlSubtype,
  getSchemaParseFn,
  headerValue,
  type inferSchemaIn,
  type inferSchemaOut,
  InputStreamOncePromise,
  isSchemaZodEsque,
  logger,
  type MachinePresetName,
  ManualWaitpointPromise,
  OutOfMemoryError,
  type PipeStreamOptions,
  type RealtimeDefinedInputStream,
  type RealtimeDefinedStream,
  resourceCatalog,
  SemanticInternalAttributes,
  SESSION_IN_CONSUMED_ID_HEADER,
  SESSION_IN_EVENT_ID_HEADER,
  TURN_JOIN_INJECTION_ID_HEADER,
  TURN_START_IN_SEQ_HEADER,
  TRIGGER_TURN_MARKER_SUBTYPE,
  sessionStreams,
  signals,
  SKEW_PROTECTION_THRESHOLD_SIGNAL,
  skewProtectionThresholdForTask,
  SessionChannelRouter,
  InputStreamTimeoutError,
  taskContext,
  type TaskIdentifier,
  type TaskOptions,
  type TaskRunContext,
  type TaskSchema,
  type TaskWithSchema,
  TRIGGER_CONTROL_SUBTYPE,
  TURN_HANDOVER_ANSWERED_HEADER,
  TURN_HANDOVER_UPGRADE_HEADER,
  TURN_HANDOVER_STEPS_HEADER,
  SESSION_CLOSED_HEADER,
  SESSION_CLOSED_REASON_HEADER,
  tryCatch,
  type StreamWriteResult,
  type WriterStreamOptions,
  type RouterCheckpoint,
  type SessionRouteTable,
  type SessionStreamRecord,
  type AnySessionChannel,
  type SessionChannelName,
  type AnyChatEvent,
  type ChatEventActions,
  type ValidatedWebhookKey,
  type ValidateWebhookFilter,
  type NarrowWebhookEvent,
  type AnyWebhookEndpoint,
  type InferWebhookEndpointEvent,
  type SessionRunHandover,
} from "@trigger.dev/core/v3";
import { compareDeploymentVersions } from "@trigger.dev/core/v3/isomorphic";
import type {
  streamText as aiStreamTextSignature,
  FinishReason,
  LanguageModelUsage,
  ModelMessage,
  SystemModelMessage,
  ProviderMetadata,
  Tool,
  ToolSet,
  UIMessage,
  UIMessageChunk,
  UIMessageStreamOptions,
  JSONSchema7,
  Schema,
} from "ai";
import { chatEvent, normalizeKeyString } from "./webhooks.js";
import { fetchPublicFile } from "./modelFileDownload.js";
// Runtime VALUES go through the ESM/CJS shim so the CJS build can `require`
// ESM-only `ai@7` (see ../imports/ai-runtime.ts).
import { type Attributes, trace } from "@opentelemetry/api";
import { traceSessionIdle } from "./sessionTracing.js";
import { waitForChatRouteAfterIdle } from "./chatRouteWait.js";
import {
  tool as aiTool,
  convertToModelMessages,
  dynamicTool,
  generateId as generateMessageId,
  getToolName,
  isToolUIPart,
  jsonSchema,
  streamText as aiStreamText,
  zodSchema,
} from "../imports/ai-runtime.js";
import {
  createTranscriptShadow,
  defaultStorage,
  diffTranscript,
  fingerprintMessage,
  parseTranscriptRuntimeState,
  restoreModelLane,
  type TranscriptChange,
  type TranscriptChangeReason,
  type TranscriptLoadResult,
  type TranscriptRuntimeState,
  type TranscriptChannelBinding,
  type TranscriptShadow,
  type TranscriptStorage,
  type TranscriptStorageContext,
} from "./transcriptStorage.js";
import { responseAfterCompaction } from "./compactionResponse.js";
import { withToolResultsInCallOrder } from "./toolResultOrder.js";
import { ManagedChatResponse, createOrderedChatWriter } from "./managedChatResponse.js";
import { reduceUIMessageChunks } from "./uiMessageChunks.js";
import { forwardSubAgentChunks } from "./subAgentStream.js";
import type { ChatStream } from "./chat-client.js";
import {
  convertSteeredMessages,
  generationResponseMessages,
  retainStepMessages,
  steeringMarkers,
  withoutInjectionMarkers,
  type SteeringInjection,
} from "./steeringContext.js";

let transcriptStorageOverride: TranscriptStorage<unknown> | undefined;

/**
 * Test-only override for the storage `chat.agent` persists through, so a
 * test can capture the exact changesets the runtime produces.
 * @internal
 */
export function __setTranscriptStorageForTests(
  storage: TranscriptStorage<unknown> | undefined
): void {
  transcriptStorageOverride = storage;
}
import {
  type ChatInputChunk,
  type ChatTaskWirePayload,
  type InferChatClientData,
  type InferChatUIMessage,
  type InferChatUIMessageFromTools,
  BACKGROUND_INJECTION_TYPE,
  DEFAULT_BASE_URL,
  PENDING_MESSAGE_INJECTED_TYPE,
  upsertIncomingMessage,
  chatRunTags,
  dropUnbackedToolResolutions,
  resolveClientToolResolution,
  sanitizeClientMessage,
  sanitizeClientWirePayload,
} from "./ai-shared.js";
import { auth } from "./auth.js";
import { locals } from "./locals.js";
import { metadata } from "./metadata.js";
import type { ResolvedPrompt } from "./prompt.js";
import type { ResolvedSkill } from "./skill.js";

// `ToolCallOptions` is defined locally rather than imported from `ai`: v7
// renamed/removed that export (it's `ToolExecutionOptions<CONTEXT>` now), so a
// direct import breaks on v7. This structural shape is wider than both majors'
// and reads the user-context field under both names (`experimental_context` on
// v6, `context` on v7).
type ToolCallOptions = {
  toolCallId: string;
  messages?: ModelMessage[];
  abortSignal?: AbortSignal;
  experimental_context?: unknown;
  context?: unknown;
};
// Bash-skill runtime lives in `./agentSkillsRuntime.ts` (exposed as
// the `@trigger.dev/sdk/ai/skills-runtime` subpath). It's a normal
// static import — `ai.ts` is server-only by reachability now that
// browser-side primitives (PENDING_MESSAGE_INJECTED_TYPE and the
// chat-task wire types) live in `./ai-shared.ts`. Any browser bundle
// that wants those primitives imports `./ai-shared.js` directly and
// never touches `ai.ts`'s module graph, so the `node:*` builtins
// pulled in transitively here never reach a client chunk.
import { readFileInSkill, runBashInSkill } from "./agentSkillsRuntime.js";
import { ensureAiSdkTelemetry } from "./aiAutoTelemetry.js";
import { withResolvedExternalDeploymentId } from "./externalDeploymentId.js";
import { type ChatVersionSkewPolicy, resolvePinToFollow } from "./chatVersionSkew.js";
import {
  type SessionChannelHandleFor,
  type SessionHandle,
  type SessionPipeStreamOptions,
  sessions,
  type SessionSubscribeOptions,
  type SessionTriggerConfigInput,
} from "./sessions.js";
import { createTask, isSandboxTask } from "./shared.js";
import { withJsonToolResults } from "./toolOutputJson.js";
import { triggerConcurrencyBody } from "./concurrency-shared.js";
import {
  type AskedApproval,
  handoverStepCarried,
  handoverToolsCanRunAnyOfStep,
  decideHandoverHoldNow,
  decideHandoverReplay,
  handoverApprovalState,
  HandoverHeldSignal,
  HandoverStepReplayError,
  holdHandoverPartial,
  heldApprovalChunks,
  isRouteSynthesizedApprovalId,
  type SettledCall,
  holdHandoverStep,
  readHandoverApprovals,
  routeAskedRequestId,
} from "./handover-approval.js";
import { markChatAgentRunForStreamsWarning } from "./streams.js";
import { tracer } from "./tracer.js";

/** Re-export for typing `ctx` in `chat.agent` hooks without importing `@trigger.dev/core`. */
export type { TaskRunContext } from "@trigger.dev/core/v3";

const METADATA_KEY = "tool.execute.options";

/**
 * Wrapper around `convertToModelMessages` that always passes
 * `ignoreIncompleteToolCalls: true` to prevent failures from
 * stopped/aborted conversations with partial tool parts.
 */
function toModelMessages(messages: UIMessage[], context?: UIMessage[]): Promise<ModelMessage[]> {
  // Pass the resolved per-turn `tools` (if any) so the AI SDK can look up each
  // tool's `toModelOutput` and re-apply it to prior-turn tool results. Without
  // `tools` it falls back to JSON-stringifying the raw output (TRI-10149). The
  // conditional spread keeps the options object byte-identical to the no-tools
  // path when nothing was declared.
  const tools = locals.get(chatResolvedToolsKey);
  return convertSteeredMessages(
    messages,
    async (batch) =>
      withJsonToolResults(
        await convertToModelMessages(batch, {
          ignoreIncompleteToolCalls: true,
          ...(tools ? { tools } : {}),
        })
      ),
    locals.get(chatSteeringInjectionsKey) ?? new Map(),
    context ?? locals.get(chatCurrentUIMessagesKey) ?? messages,
    context !== undefined || locals.get(chatCurrentUIMessagesKey) !== undefined
  );
}

export type ToolCallExecutionOptions = {
  toolCallId: string;
  experimental_context?: unknown;
  /** v7 name for the user context (`experimental_context` on v6). */
  context?: unknown;
  /** Chat context — only present when the tool runs inside a chat.agent turn. */
  chatId?: string;
  turn?: number;
  continuation?: boolean;
  clientData?: unknown;
  /** Serialized chat.local values from the parent run. @internal */
  chatLocals?: Record<string, unknown>;
};

/** Chat context stored in locals during each chat.agent turn for auto-detection. */
type ChatTurnContext<TClientData = unknown> = {
  chatId: string;
  turn: number;
  continuation: boolean;
  clientData?: TClientData;
  recordUserMessage?: boolean;
};
const chatTurnContextKey = locals.create<ChatTurnContext>("chat.turnContext");

/**
 * The running chat turn's `chatId`, `turn` and `clientData`: the one place every callback event
 * the SDK builds takes them from, so a callback never lacks the `clientData` its siblings get.
 * All three are undefined outside a turn. One locals lookup; the values are not copied.
 */
function chatEventContext(): { chatId?: string; turn?: number; clientData?: unknown } {
  const ctx = locals.get(chatTurnContextKey);
  return { chatId: ctx?.chatId, turn: ctx?.turn, clientData: ctx?.clientData };
}

/**
 * Per-run slot holding the Session handle that backs this chat's `.in` /
 * `.out` channels. Populated at the top of `chatAgent`'s run function from
 * `payload.sessionId`; read by every module-level helper (`chatStream`,
 * `messagesInput`, `stopInput`) so the chat.agent internals can remain
 * the same module-level shape they were when the I/O was run-scoped.
 * @internal
 */
const chatSessionHandleKey = locals.create<SessionHandle>("chat.sessionHandle");
// The external `chatId` from the boot payload — the value `ToolCallExecutionOptions.chatId`
// is documented to carry. Custom-agent loops never set per-turn context, so subtask tool
// metadata reads this directly rather than the Session handle id.
const chatExternalIdKey = locals.create<string>("chat.externalId");

/**
 * Set at boot when a continuation run inherited an interrupted turn (a
 * partial assistant reply on `session.out`). Consumed by the first channel
 * turn's ack so the re-emitted placeholder reads as a recovery resume rather
 * than a silent duplicate. Boxed so the ack site can flip it to false.
 * @internal
 */
const chatChannelRecoveryPendingKey = locals.create<{ value: boolean }>(
  "chat.channelRecoveryPending"
);

/**
 * S2 seq_num of the most recent `turn-complete` control record written by
 * this worker. Read by `writeTurnCompleteChunk` to know what to trim back
 * to when the next turn finishes, keeping `session.out` bounded to ~one
 * turn at steady state.
 *
 * Seeded at boot from `ChatSnapshotV1.lastOutEventId` (which is exactly
 * the previous turn-complete's seq_num). Wrapped in a mutable holder so
 * `writeTurnCompleteChunk` can advance it without going through a setter.
 * @internal
 */
const lastTurnCompleteSeqNumKey = locals.create<{ value: number | undefined }>(
  "chat.lastTurnCompleteSeqNum"
);

/**
 * Scan `session.out` for the latest `turn-complete` control record and
 * return its `session-in-event-id` header value — the committed-consume
 * cursor on `.in` as of that turn-complete. Used at worker boot to seed
 * the `.in` subscription so already-processed user messages don't get
 * replayed from S2.
 *
 * Implementation is a non-blocking records read (`wait=0`) — the
 * endpoint returns everything currently stored (including pre-trim
 * records, since S2 trims are eventually consistent) in one shot, and
 * we keep the LAST matching header. The previous SSE-based scan had to
 * idle-wait a full 5s window to know it reached the tail, which put a
 * constant ~6s tax on every continuation boot.
 *
 * Returns `undefined` if no `turn-complete` carrying the header has been
 * written yet — first-turn-ever, first turn post-OOM-with-no-prior-runs,
 * a `turn-complete` written before this header existed, or a server old
 * enough that the records endpoint doesn't serialize headers. Callers
 * fall back to subscribing `.in` from seq 0 in that case; the slim-wire
 * merge handles any dedup against snapshot-restored messages.
 * @internal
 */
async function findLatestSessionInCursor(chatId: string): Promise<number | undefined> {
  const apiClient = apiClientManager.clientOrThrow();
  const response = await apiClient.readSessionStreamRecords(chatId, "out");
  let latestCursor: number | undefined;
  for (const record of response.records) {
    if (controlSubtype(record.headers) !== TRIGGER_CONTROL_SUBTYPE.TURN_COMPLETE) continue;
    const raw = headerValue(record.headers, SESSION_IN_EVENT_ID_HEADER);
    if (!raw) continue;
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed)) latestCursor = parsed;
  }
  return latestCursor;
}

/**
 * Versioned blob written to the object store after every turn completes
 * (when no `hydrateMessages` hook is registered). Read at run boot to seed
 * the accumulator with prior conversation state.
 *
 * The shape is shared with the Sessions dashboard via `@trigger.dev/core/v3`.
 * Customer code shouldn't reach in here; the SDK transports surface the
 * messages through the standard `messages` accumulator.
 *
 * @internal
 */
export type ChatSnapshotV1<TUIMessage extends UIMessage = UIMessage> =
  CoreChatSnapshotV1<TUIMessage>;
/** @internal */
export type { ChatInputChunk, ChatTaskWirePayload };

export {
  __readChatSnapshotProductionPathForTests,
  __setReadChatSnapshotImplForTests,
  __setWriteChatSnapshotImplForTests,
  __writeChatSnapshotProductionPathForTests,
} from "./chatSnapshotIo.js";

export {
  defaultStorage,
  memoryTranscriptStorage,
  reduceTranscriptChanges,
  snapshotTranscriptStorage,
  type LoadContextEvent,
  type MemoryTranscriptStorage,
  type TranscriptChange,
  type TranscriptChangeReason,
  type TranscriptChangeset,
  type TranscriptCursors,
  type TranscriptLoadOptions,
  type TranscriptLoadResult,
  type TranscriptScope,
  type TranscriptState,
  type TranscriptStorage,
  type TranscriptStorageContext,
} from "./transcriptStorage.js";

/**
 * Merge two `UIMessage[]` lists by `id`, with the second list winning on
 * collision. Used at run boot to combine the snapshot's persisted history
 * with the replayed `session.out` tail — replay produces the freshest
 * representation of any assistant message that landed after the snapshot's
 * cursor, so it should overwrite the older copy from the snapshot.
 *
 * Order: items unique to `a` keep their original positions; items unique to
 * `b` are appended at the end in their `b` order; collisions take `b`'s
 * value but keep the position they had in `a`.
 *
 * @internal
 */
function mergeByIdReplaceWins<TUIMessage extends UIMessage>(
  a: TUIMessage[],
  b: TUIMessage[]
): TUIMessage[] {
  if (b.length === 0) return [...a];
  if (a.length === 0) return [...b];
  const indexById = new Map<string, number>();
  for (let i = 0; i < a.length; i++) {
    const id = a[i]!.id;
    if (typeof id === "string" && id.length > 0) indexById.set(id, i);
  }
  const result = [...a];
  for (const next of b) {
    const id = next.id;
    if (typeof id === "string" && id.length > 0 && indexById.has(id)) {
      result[indexById.get(id)!] = next;
    } else {
      const newIdx = result.length;
      result.push(next);
      if (typeof id === "string" && id.length > 0) indexById.set(id, newIdx);
    }
  }
  return result;
}

/**
 * Test-only entry point for `mergeByIdReplaceWins`. The merge helper is the
 * one piece of slim-wire boot logic that's purely functional, so it earns a
 * direct unit test that exercises empty inputs, id collisions, no-id append,
 * order preservation, and the replay-wins-on-collision invariant. Mirrors
 * the `__*ProductionPathForTests` pattern used for the snapshot/replay
 * helpers above.
 *
 * Not part of the public API.
 * @internal
 */
export function __mergeByIdReplaceWinsForTests<TUIMessage extends UIMessage>(
  a: TUIMessage[],
  b: TUIMessage[]
): TUIMessage[] {
  return mergeByIdReplaceWins<TUIMessage>(a, b);
}

/**
 * Test-only override hook — `mockChatAgent` installs a fake replay that
 * returns a synthetic `UIMessage[]` so unit tests can drive the boot loop
 * without an SSE subscription. Mirrors the snapshot setters above. Not
 * part of the public API.
 * @internal
 */
type ReplaySessionOutTailResult<TUIMessage extends UIMessage> = {
  /** Messages whose `finish` chunk landed before the run died. Safe to seed the chain. */
  settled: TUIMessage[];
  /**
   * The trailing assistant message whose `finish` chunk never arrived —
   * an orphan from a cancel / crash / OOM. `cleanupAbortedParts` has
   * already stripped streaming-in-progress fragments. `undefined` if
   * the tail ended cleanly (every segment closed).
   */
  partial: TUIMessage | undefined;
  /**
   * The trailing assistant message BEFORE `cleanupAbortedParts` ran. Same
   * `undefined` semantics as `partial`. Use this when you need to inspect
   * tool parts the cleanup would strip (e.g. `input-available` /
   * `input-streaming` orphans surfaced via `pendingToolCalls`).
   */
  partialRaw: TUIMessage | undefined;
  /**
   * Set when the last thing on the stream is a `turn-handover` record: the
   * previous run stopped at a step boundary and `partial` is the reply so far,
   * every step in it finished. The turn is continued, not answered again.
   * `answeredId` is the user message the reply answers (absent from older SDKs).
   */
  handover?: { steps: number; answeredId?: string };
};

type ReplaySessionOutTailImpl = <TUIMessage extends UIMessage>(
  sessionId: string,
  options?: { lastEventId?: string }
) => Promise<ReplaySessionOutTailResult<TUIMessage>>;
let replaySessionOutTailImpl: ReplaySessionOutTailImpl | undefined;

export function __setReplaySessionOutTailImplForTests(
  impl: ReplaySessionOutTailImpl | undefined
): void {
  replaySessionOutTailImpl = impl;
}

/**
 * Drain `session.out` from `lastEventId` (or the start) and reduce the
 * remaining `UIMessageChunk`s back into `UIMessage[]`. Used at run boot to
 * catch any chunks that landed AFTER the last persisted snapshot — typically
 * the chunks from the turn whose `onTurnComplete` ran but whose snapshot
 * write didn't make it to S3 before the run crashed / suspended.
 *
 * Implementation:
 *   1. `apiClient.readSessionStreamRecords` — non-SSE, `wait=0` drain.
 *      Returns immediately with whatever records exist after the cursor.
 *      The previous SSE-subscribe path paid a fixed ~1s long-poll tax on
 *      every fresh chat (timeout duration on empty streams) — unacceptable
 *      for the first-message TTFC budget.
 *   2. Filter out the agent's control chunks (`type: "trigger:*"`) — they
 *      ride on the same stream as the user-visible UIMessageChunks.
 *   3. Split chunks at `start`/`finish` boundaries so each segment is a
 *      single message, then reduce each segment with the AI SDK's reducer
 *      (the same one `useChat` uses on the browser side) via
 *      {@link reduceUIMessageChunks}, which builds only the final state.
 *   4. The trailing message — if it never received a `finish` chunk —
 *      goes through `cleanupAbortedParts` so partial in-flight parts
 *      don't leak into the next turn's accumulator. Drop it entirely
 *      if cleanup empties it.
 *
 * Errors are propagated to the caller (the boot loop wraps in try/catch and
 * `logger.warn`s); we don't swallow here so test code can observe failures
 * directly.
 * @internal
 */
async function replaySessionOutTail<TUIMessage extends UIMessage>(
  sessionId: string,
  options?: { lastEventId?: string }
): Promise<ReplaySessionOutTailResult<TUIMessage>> {
  if (replaySessionOutTailImpl) {
    return await replaySessionOutTailImpl<TUIMessage>(sessionId, options);
  }
  const apiClient = apiClientManager.clientOrThrow();
  const response = await apiClient.readSessionStreamRecords(sessionId, "out", {
    afterEventId: options?.lastEventId,
  });
  const collected: UIMessageChunk[] = [];
  let handover: { steps: number; answeredId?: string } | undefined;
  /** Chunks written by the run a handover continued in; they extend the reply before them. */
  const continuesReply = new Set<UIMessageChunk>();
  let afterHandover = false;
  for (const record of response.records) {
    const control = controlSubtype(record.headers);
    if (control === TRIGGER_CONTROL_SUBTYPE.TURN_HANDOVER) {
      const steps = Number.parseInt(
        headerValue(record.headers, TURN_HANDOVER_STEPS_HEADER) ?? "",
        10
      );
      const answeredId = headerValue(record.headers, TURN_HANDOVER_ANSWERED_HEADER);
      handover = {
        steps: Number.isFinite(steps) ? steps : 0,
        ...(answeredId ? { answeredId } : {}),
      };
      afterHandover = true;
      continue;
    }
    if (control === TRIGGER_CONTROL_SUBTYPE.TURN_COMPLETE) handover = undefined;
    // `data` is the chunk object as written by the SDK's session-out
    // writer (an AI SDK `UIMessageChunk` or a Trigger control object).
    // The route forwards it as-is — no JSON envelope to unwrap here.
    // Defensive shape checks below tolerate malformed records by
    // skipping them instead of throwing.
    const chunk: unknown = record.data;
    if (!chunk || typeof chunk !== "object") continue;
    const type = (chunk as { type?: unknown }).type;
    if (typeof type !== "string") continue;
    // Drop agent control chunks (`trigger:turn-complete`, `trigger:upgrade-required`,
    // session-state telemetry, etc.). They ride the same stream but aren't part
    // of the UIMessageChunk discriminated union and would confuse the reducer.
    if (type.startsWith("trigger:")) continue;
    // Anything written after the marker means the run that took over died too:
    // that is a cut-off reply, recovered the ordinary way.
    handover = undefined;
    // The continuing run restarts the message with `start`; chunks it writes before that (a
    // steering marker) belong to the same reply too.
    if (afterHandover && type === "start") {
      continuesReply.add(chunk as UIMessageChunk);
      afterHandover = false;
    }
    collected.push(chunk as UIMessageChunk);
  }
  if (collected.length === 0) return { settled: [], partial: undefined, partialRaw: undefined };

  // Split chunks into per-message segments. A `start` chunk demarcates the
  // beginning of an assistant message; chunks before any `start` (rare —
  // but possible if the stream begins mid-message after a resume) get
  // bundled into a leading "implicit" segment so we don't drop them silently.
  type Segment = { chunks: UIMessageChunk[]; closed: boolean };
  const segments: Segment[] = [];
  let current: Segment | undefined;
  for (const chunk of collected) {
    if (chunk.type === "start" && current && continuesReply.has(chunk)) {
      // The run a handover continued in restarts the same message.
      current.chunks.push(chunk);
      continue;
    }
    if (chunk.type === "start") {
      current = { chunks: [chunk], closed: false };
      segments.push(current);
      continue;
    }
    if (!current) {
      // Chunk arrived before any `start`. Synthesize a segment so the reducer
      // has something to work with. The reducer tolerates a missing `start`
      // and leaves the message ID empty.
      current = { chunks: [], closed: false };
      segments.push(current);
    }
    current.chunks.push(chunk);
    if (chunk.type === "finish") {
      current.closed = true;
      current = undefined;
    }
  }

  const settled: TUIMessage[] = [];
  let partial: TUIMessage | undefined;
  let partialRaw: TUIMessage | undefined;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const isTrailing = i === segments.length - 1 && !seg.closed;
    let last: UIMessage | undefined;
    try {
      last = await reduceUIMessageChunks(seg.chunks);
    } catch (error) {
      // Reducer error — the segment is malformed. Skip it and keep going so a
      // single corrupt chunk doesn't sink the entire replay.
      logger.warn("chat.agent: replay reducer failed for segment; skipping", {
        sessionId,
        segmentIndex: i,
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    if (!last) continue;
    if (isTrailing) {
      const cleaned = cleanupAbortedParts(last as TUIMessage);
      if (cleaned.parts.length === 0) continue;
      partial = cleaned;
      // Keep the raw pre-cleanup message too — recovery boot extracts
      // `pendingToolCalls` from it, since `cleanupAbortedParts` strips
      // exactly the input-streaming / input-available tool parts that
      // we want to surface.
      partialRaw = last as TUIMessage;
    } else {
      settled.push(last as TUIMessage);
    }
  }
  return { settled, partial, partialRaw, ...(partial && handover ? { handover } : {}) };
}

/**
 * Test-only entry point that bypasses `__setReplaySessionOutTailImplForTests`
 * and reaches the real `apiClient.readSessionStreamRecords` + chunk-segment
 * splitter + {@link reduceUIMessageChunks} reducer. Pairs with the snapshot
 * production-path wrappers above. Lets `replay-session-out.test.ts` drive
 * synthetic chunk sequences through the real reducer to lock down chunk-
 * stream → `UIMessage[]` correctness — if the AI SDK's chunk semantics
 * shift in a future version, the test catches it before customers do.
 *
 * Tests should stub `apiClient.readSessionStreamRecords` to return the
 * recorded chunks as session stream records.
 *
 * Not part of the public API.
 * @internal
 */
export async function __replaySessionOutTailProductionPathForTests<TUIMessage extends UIMessage>(
  sessionId: string,
  options?: { lastEventId?: string }
): Promise<TUIMessage[]> {
  const saved = replaySessionOutTailImpl;
  replaySessionOutTailImpl = undefined;
  try {
    const { settled, partial } = await replaySessionOutTail<TUIMessage>(sessionId, options);
    return partial !== undefined ? [...settled, partial] : settled;
  } finally {
    replaySessionOutTailImpl = saved;
  }
}

/**
 * Test-only override hook for `replaySessionInTail`. Mirrors
 * `__setReplaySessionOutTailImplForTests` so unit tests can drive the boot
 * loop's chain-reconstruction logic without an HTTP round-trip.
 * @internal
 */
type ReplaySessionInTailImpl = <TUIMessage extends UIMessage>(
  sessionId: string,
  options?: { lastEventId?: string }
) => Promise<
  | { message: TUIMessage; metadata: unknown; seqNum: number }[]
  | {
      messages: { message: TUIMessage; metadata: unknown; seqNum: number }[];
      channelEvents: ReplayedChannelEvent[];
      stops?: number[];
    }
>;

let replaySessionInTailImpl: ReplaySessionInTailImpl | undefined;

export function __setReplaySessionInTailImplForTests(
  impl: ReplaySessionInTailImpl | undefined
): void {
  replaySessionInTailImpl = impl;
}

/**
 * Drain `session.in` from `lastEventId` (or the start) and surface the user
 * messages that landed past the cursor. Mirror of `replaySessionOutTail` —
 * both reads run at continuation boot so the SDK can reconstruct
 * conversational order across a dead run that never wrote `onTurnComplete`.
 *
 * `session.in` carries the {@link ChatInputChunk} tagged union:
 *   - `kind: "message"` — a `ChatTaskWirePayload` envelope for a new user
 *     message (`trigger: "submit-message"`) or a regeneration. Only the
 *     submit-message records carry a `payload.message`; regenerations,
 *     preload / close / action / handover-prepare have no message.
 *   - `kind: "stop"` — mid-turn cancellation signal. Not a message.
 *   - `kind: "handover"` / `kind: "handover-skip"` — head-start signals.
 *     Not user messages.
 *
 * This function filters to the first variant and returns the embedded
 * `UIMessage`s in seq_num order, paired with their seq_num so the caller
 * can advance the session.in cursor past them.
 *
 * Errors are propagated to the caller (the boot loop wraps in try/catch
 * and `logger.warn`s); we don't swallow here so test code can observe
 * failures directly.
 * @internal
 */
async function replaySessionInTail<TUIMessage extends UIMessage>(
  sessionId: string,
  options?: { lastEventId?: string }
): Promise<{ message: TUIMessage; metadata: unknown; seqNum: number }[]> {
  return (await replaySessionInTailWithChannels<TUIMessage>(sessionId, options)).messages;
}

/** A channel delivery recorded on `session.in` that the dead predecessor never turned into a turn. */
type ReplayedChannelEvent = { channelEvent: unknown; metadata: unknown; seqNum: number };

/**
 * The full unprocessed `session.in` tail: browser messages and channel deliveries, each with its
 * seq_num, so recovery can dispatch them in the order they arrived rather than messages first.
 */
async function replaySessionInTailWithChannels<TUIMessage extends UIMessage>(
  sessionId: string,
  options?: { lastEventId?: string }
): Promise<{
  messages: { message: TUIMessage; metadata: unknown; seqNum: number }[];
  channelEvents: ReplayedChannelEvent[];
  /** Seq nums of `stop` records on the tail. Only a handed-over turn acts on them. */
  stops: number[];
  /** The highest seq read, of any record: the end of the replay window this read saw. */
  lastSeqNum?: number;
}> {
  if (replaySessionInTailImpl) {
    const replayed = await replaySessionInTailImpl<TUIMessage>(sessionId, options);
    return Array.isArray(replayed)
      ? { messages: replayed, channelEvents: [], stops: [] }
      : { ...replayed, stops: replayed.stops ?? [] };
  }
  const apiClient = apiClientManager.clientOrThrow();
  const response = await apiClient.readSessionStreamRecords(sessionId, "in", {
    afterEventId: options?.lastEventId,
  });
  const out: { message: TUIMessage; metadata: unknown; seqNum: number }[] = [];
  const channelEvents: ReplayedChannelEvent[] = [];
  const stops: number[] = [];
  let lastSeqNum: number | undefined;
  for (const record of response.records) {
    if (
      Number.isFinite(record.seqNum) &&
      (lastSeqNum === undefined || record.seqNum > lastSeqNum)
    ) {
      lastSeqNum = record.seqNum;
    }
    // session.in writers POST `JSON.stringify(chunk)` directly; the
    // webapp wraps that in `{ data: <string>, id }` and stores it on
    // S2. The records endpoint hands `data` back as the original
    // string — unlike session.out (where the writer puts a chunk
    // OBJECT into the envelope and the route forwards it as an
    // object). Defensive: handle both shapes so future writer changes
    // on either side don't silently lose records.
    let chunk: unknown = record.data;
    if (typeof chunk === "string") {
      try {
        chunk = JSON.parse(chunk);
      } catch {
        continue;
      }
    }
    if (!chunk || typeof chunk !== "object") continue;
    const kind = (chunk as { kind?: unknown }).kind;
    if (kind === "stop") stops.push(record.seqNum);
    if (kind !== "message") continue;
    const payload = (
      chunk as {
        payload?: {
          trigger?: unknown;
          message?: unknown;
          metadata?: unknown;
          channelEvent?: unknown;
        };
      }
    ).payload;
    if (!payload || payload.trigger !== "submit-message") continue;
    const message =
      payload.message && typeof payload.message === "object"
        ? sanitizeClientMessage(payload.message as UIMessage)
        : undefined;
    if (!message) {
      if (payload.channelEvent && typeof payload.channelEvent === "object") {
        channelEvents.push({
          channelEvent: payload.channelEvent,
          metadata: payload.metadata,
          seqNum: record.seqNum,
        });
      }
      continue;
    }
    out.push({
      message: message as TUIMessage,
      metadata: payload.metadata,
      seqNum: record.seqNum,
    });
  }
  return {
    messages: out,
    channelEvents,
    stops,
    ...(lastSeqNum !== undefined ? { lastSeqNum } : {}),
  };
}

/**
 * Test-only entry point that bypasses
 * `__setReplaySessionInTailImplForTests` and reaches the real
 * `apiClient.readSessionStreamRecords` + filter pipeline. Mirrors
 * `__replaySessionOutTailProductionPathForTests`.
 * @internal
 */
export async function __replaySessionInTailProductionPathForTests<TUIMessage extends UIMessage>(
  sessionId: string,
  options?: { lastEventId?: string }
): Promise<{ message: TUIMessage; metadata: unknown; seqNum: number }[]> {
  const saved = replaySessionInTailImpl;
  replaySessionInTailImpl = undefined;
  try {
    return await replaySessionInTail<TUIMessage>(sessionId, options);
  } finally {
    replaySessionInTailImpl = saved;
  }
}

/**
 * Resolve the Session handle for the current chat.agent run.
 *
 * Two contexts populate this:
 *   1. Inside a `chat.agent` run — `locals.chatSessionHandleKey` is set
 *      at boot (lines 4665 / 4760).
 *   2. Inside an `ai.toolExecute` subtask — the tool wrapper threads the
 *      parent's `chatId` through tool metadata under `METADATA_KEY`. We
 *      lazily open the session from that chatId here so subtasks can use
 *      `chat.stream.writer({ target: "root" })` to write back to the
 *      parent's chat session without any wiring.
 *
 * Throws if neither is available.
 * @internal
 */
function getChatSession(): SessionHandle {
  let handle = locals.get(chatSessionHandleKey);
  if (handle) return handle;

  // Fallback: subtask context. The parent threaded chatId via tool metadata.
  const toolMeta = metadata.get(METADATA_KEY) as ToolCallExecutionOptions | undefined;
  if (toolMeta?.chatId) {
    handle = sessions.open(toolMeta.chatId);
    locals.set(chatSessionHandleKey, handle);
    return handle;
  }

  throw new Error(
    "chat.agent session handle is not initialized. This indicates a chat.agent helper was used outside of a chat.agent run, or the transport did not send a sessionId."
  );
}

/**
 * Stamp `gen_ai.conversation.id` on the active span at chat-run boot.
 * The run-level span is already alive when the run callback fires, so
 * `TaskContextSpanProcessor.onStart` (which stamps subsequent spans
 * automatically) won't catch it — set explicitly here.
 */
function stampConversationIdOnActiveSpan(
  conversationId: string | undefined,
  span = trace.getActiveSpan()
): void {
  if (!span || !conversationId) return;
  span.setAttribute(SemanticInternalAttributes.GEN_AI_CONVERSATION_ID, conversationId);
}

type ToolResultContent = Array<
  | {
      type: "text";
      text: string;
    }
  | {
      type: "image";
      data: string;
      mimeType?: string;
    }
>;

export type ToolOptions<TResult> = {
  experimental_toToolResultContent?: (result: TResult) => ToolResultContent;
};

/** Satisfies AI SDK `ToolSet` index signature alongside concrete `Tool` input/output types. */
type ToolSetCompatible<T extends Tool<any, any>> = T & NonNullable<ToolSet[string]>;

function assertTaskUsableAsTool(task: AnyTask): void {
  if (("schema" in task && !task.schema) || ("jsonSchema" in task && !task.jsonSchema)) {
    throw new Error(
      "Cannot convert this task to to a tool because the task has no schema. Make sure to either use schemaTask or a task with an input jsonSchema."
    );
  }
}

const TOOL_CALL_ID_TAG_PREFIX = "toolCallId:";

/**
 * Shared implementation: run a task as a tool invocation (`triggerAndSubscribe` + tool metadata).
 * Used by {@link toolExecute} and the deprecated `ai.tool()` wrapper.
 */
function createTaskToolExecuteHandler<
  TIdentifier extends string,
  TTaskSchema extends TaskSchema | undefined = undefined,
  TInput = void,
  TOutput = unknown,
>(
  task: TaskWithSchema<TIdentifier, TTaskSchema, TOutput> | Task<TIdentifier, TInput, TOutput>
): (input: unknown, toolOpts: ToolCallOptions | undefined) => Promise<TOutput> {
  assertTaskUsableAsTool(task);

  return async function taskToolExecuteHandler(
    input: unknown,
    toolOpts: ToolCallOptions | undefined
  ): Promise<TOutput> {
    toolOpts?.abortSignal?.throwIfAborted();

    const tags = toolOpts?.toolCallId
      ? [`${TOOL_CALL_ID_TAG_PREFIX}${toolOpts.toolCallId}`]
      : undefined;

    // Never forward ambient parent chat state or tool context into a sandbox run.
    if (isSandboxTask(task)) {
      return await task
        .triggerAndSubscribe(input as inferSchemaIn<TTaskSchema>, {
          tags,
          signal: toolOpts?.abortSignal,
        })
        .unwrap();
    }

    const toolMeta: ToolCallExecutionOptions = {
      toolCallId: toolOpts?.toolCallId ?? "",
    };
    // v6 passes user context as `experimental_context`, v7 as `context`. Read
    // whichever is set and stamp both so subtasks reading either name work.
    const toolContext = toolOpts?.context ?? toolOpts?.experimental_context;
    if (toolContext !== undefined) {
      try {
        const serialized = JSON.parse(JSON.stringify(toolContext));
        toolMeta.experimental_context = serialized;
        toolMeta.context = serialized;
      } catch {
        /* non-serializable */
      }
    }

    const chatCtx = locals.get(chatTurnContextKey);
    if (chatCtx) {
      toolMeta.chatId = chatCtx.chatId;
      toolMeta.turn = chatCtx.turn;
      toolMeta.continuation = chatCtx.continuation;
      toolMeta.clientData = chatCtx.clientData;
    } else {
      // Hand-rolled chat.customAgent loops never set per-turn context, but
      // the wrapper records the boot payload's external chatId at run boot
      // — thread it so subtask chat helpers (`chat.stream.writer` with
      // target "root") can open the parent's session.
      const chatExternalId = locals.get(chatExternalIdKey);
      if (chatExternalId) {
        toolMeta.chatId = chatExternalId;
      }
    }

    const chatLocals: Record<string, unknown> = {};
    for (const entry of chatLocalRegistry) {
      const value = locals.get(entry.key);
      if (value !== undefined) {
        chatLocals[entry.id] = value;
      }
    }
    if (Object.keys(chatLocals).length > 0) {
      toolMeta.chatLocals = chatLocals;
    }

    return await task
      .triggerAndSubscribe(input as inferSchemaIn<TTaskSchema>, {
        metadata: {
          [METADATA_KEY]: toolMeta as any,
        },
        tags,
        signal: toolOpts?.abortSignal,
      })
      .unwrap();
  };
}

/**
 * Returns an `execute` function for the AI SDK `tool()` helper (or any compatible tool definition).
 * Preferred API for task-backed tools: the same Trigger wiring as the deprecated `ai.tool()`
 * (`triggerAndSubscribe`, tool-call metadata, chat context, `chat.local` serialization) without
 * building the tool object. You supply `description`, `inputSchema`, and any AI-SDK-only options
 * (e.g. `experimental_toToolResultContent`) on `tool()` yourself.
 *
 * When `task` has `sandbox` enabled, ambient chat context, `clientData`, `chat.local` values, and
 * tool `context` are omitted from run metadata so parent data is not sent into the sandbox.
 *
 * @example
 * ```ts
 * import { tool } from "ai";
 * import { z } from "zod";
 * import { ai } from "@trigger.dev/sdk/ai";
 * import { myTask } from "./trigger/myTask";
 *
 * export const myTool = tool({
 *   description: myTask.description ?? "",
 *   inputSchema: z.object({ id: z.string() }),
 *   execute: ai.toolExecute(myTask),
 * });
 * ```
 */
function toolExecute<TIdentifier extends string, TInput = void, TOutput = unknown>(
  task: Task<TIdentifier, TInput, TOutput>
): (input: TInput, toolOpts: ToolCallOptions) => Promise<TOutput>;
function toolExecute<
  TIdentifier extends string,
  TTaskSchema extends TaskSchema | undefined = undefined,
  TOutput = unknown,
>(
  task: TaskWithSchema<TIdentifier, TTaskSchema, TOutput>
): (input: inferSchemaIn<TTaskSchema>, toolOpts: ToolCallOptions) => Promise<TOutput>;
function toolExecute<
  TIdentifier extends string,
  TTaskSchema extends TaskSchema | undefined = undefined,
  TInput = void,
  TOutput = unknown,
>(
  task: TaskWithSchema<TIdentifier, TTaskSchema, TOutput> | Task<TIdentifier, TInput, TOutput>
): (
  input: TTaskSchema extends TaskSchema ? inferSchemaIn<TTaskSchema> : TInput,
  toolOpts: ToolCallOptions
) => Promise<TOutput> {
  return createTaskToolExecuteHandler(task) as (
    input: TTaskSchema extends TaskSchema ? inferSchemaIn<TTaskSchema> : TInput,
    toolOpts: ToolCallOptions
  ) => Promise<TOutput>;
}

/**
 * @deprecated Use `tool()` from the `ai` package with `execute: ai.toolExecute(task)` instead.
 * This helper may be removed in a future major release.
 */
function toolFromTask<TIdentifier extends string, TInput = void, TOutput = unknown>(
  task: Task<TIdentifier, TInput, TOutput>,
  options?: ToolOptions<TOutput>
): ToolSetCompatible<Tool<TInput, TOutput>>;
/** @deprecated Use `tool()` from `ai` with `execute: ai.toolExecute(task)`. */
function toolFromTask<
  TIdentifier extends string,
  TTaskSchema extends TaskSchema | undefined = undefined,
  TOutput = unknown,
>(
  task: TaskWithSchema<TIdentifier, TTaskSchema, TOutput>,
  options?: ToolOptions<TOutput>
): ToolSetCompatible<Tool<inferSchemaIn<TTaskSchema>, TOutput>>;
/** @deprecated Use `tool()` from `ai` with `execute: ai.toolExecute(task)`. */
function toolFromTask<
  TIdentifier extends string,
  TTaskSchema extends TaskSchema | undefined = undefined,
  TInput = void,
  TOutput = unknown,
>(
  task: TaskWithSchema<TIdentifier, TTaskSchema, TOutput> | Task<TIdentifier, TInput, TOutput>,
  options?: ToolOptions<TOutput>
): ToolSetCompatible<
  TTaskSchema extends TaskSchema ? Tool<inferSchemaIn<TTaskSchema>, TOutput> : Tool<TInput, TOutput>
> {
  const executeFromTaskInput = createTaskToolExecuteHandler(task);

  // Zod-backed tasks: use static `tool()` so runtime shape matches `ToolSet`. Generic task context
  // prevents `tool()` overloads from inferring input; `as any` is localized to this call only.
  if ("schema" in task && task.schema && isSchemaZodEsque(task.schema)) {
    const staticTool = aiTool({
      description: task.description ?? "",
      inputSchema: zodSchema(task.schema as any),
      execute: async (input: unknown, toolOpts: ToolCallOptions) =>
        executeFromTaskInput(input, toolOpts),
      ...(options?.experimental_toToolResultContent !== undefined
        ? { experimental_toToolResultContent: options.experimental_toToolResultContent }
        : {}),
    } as any);
    return staticTool as unknown as ToolSetCompatible<
      TTaskSchema extends TaskSchema
        ? Tool<inferSchemaIn<TTaskSchema>, TOutput>
        : Tool<TInput, TOutput>
    >;
  }

  const toolDefinition = dynamicTool({
    description: task.description,
    inputSchema: convertTaskSchemaToToolParameters(task),
    ...(options?.experimental_toToolResultContent !== undefined
      ? { experimental_toToolResultContent: options.experimental_toToolResultContent }
      : {}),
    execute: async (input: unknown, toolOpts: ToolCallOptions) =>
      executeFromTaskInput(input, toolOpts),
  });

  return toolDefinition as unknown as ToolSetCompatible<
    TTaskSchema extends TaskSchema
      ? Tool<inferSchemaIn<TTaskSchema>, TOutput>
      : Tool<TInput, TOutput>
  >;
}

function getToolOptionsFromMetadata(): ToolCallExecutionOptions | undefined {
  const tool = metadata.get(METADATA_KEY);
  if (!tool) {
    return undefined;
  }
  return tool as ToolCallExecutionOptions;
}

/**
 * Get the current tool call ID from inside a subtask invoked via `ai.toolExecute()` (or legacy `ai.tool()`).
 * Returns `undefined` if not running as a tool subtask.
 */
function getToolCallId(): string | undefined {
  const fromMetadata = getToolOptionsFromMetadata()?.toolCallId;
  if (fromMetadata) return fromMetadata;
  const tag = taskContext.ctx?.run.tags?.find((t) => t.startsWith(TOOL_CALL_ID_TAG_PREFIX));
  return tag ? tag.slice(TOOL_CALL_ID_TAG_PREFIX.length) || undefined : undefined;
}

/**
 * Get the chat context from inside a subtask invoked via `ai.toolExecute()` (or legacy `ai.tool()`) within a `chat.agent`.
 * Pass `typeof yourChatTask` as the type parameter to get typed `clientData`.
 * Returns `undefined` if the parent is not a chat task.
 *
 * @example
 * ```ts
 * const ctx = ai.chatContext<typeof myChat>();
 * // ctx?.clientData is typed based on myChat's clientDataSchema
 * ```
 */
function getToolChatContext<TChatTask extends AnyTask = AnyTask>():
  | ChatTurnContext<InferChatClientData<TChatTask>>
  | undefined {
  const opts = getToolOptionsFromMetadata();
  if (!opts?.chatId) return undefined;
  return {
    chatId: opts.chatId,
    turn: opts.turn ?? 0,
    continuation: opts.continuation ?? false,
    clientData: opts.clientData as InferChatClientData<TChatTask>,
  };
}

/**
 * Get the chat context from inside a subtask, throwing if not in a chat context.
 * Pass `typeof yourChatTask` as the type parameter to get typed `clientData`.
 *
 * @example
 * ```ts
 * const ctx = ai.chatContextOrThrow<typeof myChat>();
 * // ctx.chatId, ctx.clientData are guaranteed non-null
 * ```
 */
function getToolChatContextOrThrow<TChatTask extends AnyTask = AnyTask>(): ChatTurnContext<
  InferChatClientData<TChatTask>
> {
  const ctx = getToolChatContext<TChatTask>();
  if (!ctx) {
    throw new Error(
      "ai.chatContextOrThrow() called outside of a chat.agent context. " +
        "This helper can only be used inside a subtask invoked via ai.toolExecute() (or legacy ai.tool()) from a chat.agent."
    );
  }
  return ctx;
}

function convertTaskSchemaToToolParameters(
  task: AnyTask | TaskWithSchema<any, any, any>
): Schema<unknown> {
  if ("schema" in task) {
    // If TaskSchema is ArkTypeEsque, use ai.jsonSchema to convert it to a Schema
    if ("toJsonSchema" in task.schema && typeof task.schema.toJsonSchema === "function") {
      return jsonSchema((task.schema as any).toJsonSchema());
    }

    // If TaskSchema is ZodEsque, use ai.zodSchema to convert it to a Schema
    if (isSchemaZodEsque(task.schema)) {
      return zodSchema(task.schema as any);
    }
  }

  if ("jsonSchema" in task) {
    return jsonSchema(task.jsonSchema as JSONSchema7);
  }

  throw new Error(
    "Cannot convert task to a tool. Make sure to use a task with a schema or jsonSchema."
  );
}

export const ai = {
  /**
   * @deprecated Use `tool()` from the `ai` package with `execute: ai.toolExecute(task)` instead.
   */
  tool: toolFromTask,
  /**
   * Preferred: return value for the `execute` field of AI SDK `tool()`. Keeps Trigger subtask and
   * metadata behavior without coupling to a specific `ai` version’s `Tool` / `ToolSet` types.
   */
  toolExecute,
  currentToolOptions: getToolOptionsFromMetadata,
  /** Get the tool call ID from inside a subtask invoked via `ai.toolExecute()` (or legacy `ai.tool()`). */
  toolCallId: getToolCallId,
  /** Get chat context (chatId, turn, clientData, etc.) from inside a subtask of a `chat.agent`. Returns undefined if not in a chat context. */
  chatContext: getToolChatContext,
  /** Get chat context or throw if not in a chat context. Pass `typeof yourChatTask` for typed clientData. */
  chatContextOrThrow: getToolChatContextOrThrow,
};

/**
 * Creates a public access token for a chat task.
 *
 * This is a convenience helper that creates a multi-use trigger public token
 * scoped to the given task. Use it in a server action to provide the frontend
 * `TriggerChatTransport` with an `accessToken`.
 *
 * @example
 * ```ts
 * // actions.ts
 * "use server";
 * import { chat } from "@trigger.dev/sdk/ai";
 * import type { myChat } from "@/trigger/chat";
 *
 * export const getChatToken = () => chat.createAccessToken<typeof myChat>("my-chat");
 * ```
 */
function createChatAccessToken<TTask extends AnyTask>(
  taskId: TaskIdentifier<TTask>
): Promise<string> {
  return auth.createTriggerPublicToken(taskId as string, { expirationTime: "24h" });
}

/**
 * Mint a read-only, session-scoped token for WATCHING a chat session by its `externalId`.
 *
 * A session is addressed by `externalId`, so the same session is reachable from any surface that
 * knows it: a web `useChat` client and a Slack thread converge on one session when they share an
 * `externalId` (for a channel, the connector's `key` template produces it). This token carries
 * `read:sessions:{externalId}` only (no write): the holder can subscribe to the session's `.out`
 * stream (observe the conversation, hydrating history from the snapshot) but cannot append to `.in`.
 *
 * Use it for a dashboard viewer or a cross-surface watcher of a Slack-thread session. Run server-side
 * (needs the secret key). To CONTINUE a session from another surface (drive it, not just watch), mint
 * a read+write token instead ({@link createChatStartSessionAction}).
 *
 * The token is not renewed by the stream. When it expires the viewer's transport calls its
 * `accessToken` callback, so have that callback mint a fresh token on your server (after re-checking
 * the viewer) rather than return a fixed one.
 *
 * @example
 * ```ts
 * // actions.ts
 * "use server";
 * import { chat } from "@trigger.dev/sdk/ai";
 *
 * export const watchChat = (externalId: string) => chat.createWatchToken(externalId);
 * ```
 */
function createChatWatchToken(
  externalId: string,
  options?: { tokenTTL?: string }
): Promise<string> {
  if (!externalId) {
    throw new Error("chat.createWatchToken: externalId is required (the session addressing key).");
  }
  return auth.createPublicToken({
    scopes: { read: { sessions: externalId } },
    expirationTime: options?.tokenTTL ?? "1h",
  });
}

// ---------------------------------------------------------------------------
// Chat transport helpers — backend side
// ---------------------------------------------------------------------------

/**
 * Typed chat output stream — `.writer()`, `.pipe()`, `.append()`, and
 * `.read()` methods pre-bound to this run's Session `.out` channel and
 * typed to `UIMessageChunk`.
 *
 * Use from within a `chat.agent` run to write custom chunks:
 * ```ts
 * const { waitUntilComplete } = chat.stream.writer({
 *   execute: ({ write }) => {
 *     write({ type: "text-start", id: "status-1" });
 *     write({ type: "text-delta", id: "status-1", delta: "Processing..." });
 *     write({ type: "text-end", id: "status-1" });
 *   },
 * });
 * await waitUntilComplete();
 * ```
 *
 * Backed by the Session primitive so a chat's output outlives any single
 * run — subscribers (browser transport, server-side `ChatStream`) read
 * the session's `.out`, not a per-run stream. Run-scoped `target`
 * options on `.pipe()` are honoured as no-ops; the session is the target.
 */
/**
 * Gates `session.out` writes on the current turn's turn-start transcript
 * save, so nothing that renders an answer can reach a subscriber before the
 * message being answered is durable. Set once per turn; writes outside a
 * turn see no gate and proceed immediately.
 * @internal
 */
type ChatOutGate = {
  /** Registered work not yet settled. Drained as it settles. */
  pending: Set<Promise<unknown>>;
  /** Latched once the gate has failed open, so a turn pays the timeout at most once. */
  open: boolean;
  /**
   * Resolves when the gate fails open. Every waiter races it, so the first
   * timeout releases the callers already asleep on their own deadlines rather
   * than only the one that happened to time out.
   */
  opened: Promise<void>;
  failOpen: () => void;
};

function createChatOutGate(): ChatOutGate {
  let resolveOpened!: () => void;
  const opened = new Promise<void>((resolve) => {
    resolveOpened = resolve;
  });
  const gate: ChatOutGate = {
    pending: new Set(),
    open: false,
    opened,
    failOpen() {
      if (gate.open) return;
      gate.open = true;
      resolveOpened();
    },
  };
  return gate;
}

const chatOutGateKey = locals.create<ChatOutGate>("chat.outGate");

/**
 * How long a write waits on the gate before giving up. A storage that hangs
 * degrades to an ungated write rather than stalling the conversation.
 * @internal
 */
const CHAT_OUT_GATE_TIMEOUT_MS = 10_000;

/**
 * The ids to save non-final after a failed turn: the stream's partial answer,
 * but only while the message under its id is still that partial by content.
 * `onTurnComplete` may hand back a cloned history (same content, new objects),
 * which keeps it partial, or replace it in place, which finishes it.
 * @internal
 */
function partialStillUnfinished(
  partial: UIMessage | undefined,
  fingerprint: string | undefined,
  messages: readonly UIMessage[]
): Set<string> | undefined {
  if (!partial || fingerprint === undefined) return undefined;
  const current = messages.find((message) => message.id === partial.id);
  if (!current || fingerprintMessage(current) !== fingerprint) return undefined;
  return new Set([partial.id]);
}

/**
 * Waits out the turn's `.out` gate, then makes sure the turn's `turn-start`
 * marker is written, so it is the first thing a turn puts on `.out` and nothing
 * is visible to a reader before the turn's start work has landed.
 */
async function awaitChatOutGate(): Promise<void> {
  await awaitChatOutGateOpen();
  await locals.get(chatTurnStartKey)?.();
}

async function awaitChatOutGateOpen(): Promise<void> {
  const gate = locals.get(chatOutGateKey);
  if (!gate || gate.open) return;
  const deadline = Date.now() + CHAT_OUT_GATE_TIMEOUT_MS;
  while (gate.pending.size > 0) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      gate.failOpen();
      return;
    }
    const waitingOn = [...gate.pending];
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(waitingOn),
        gate.opened,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve();
          }, remaining);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (gate.open) return;
    if (timedOut) {
      gate.failOpen();
      return;
    }
    for (const settled of waitingOn) gate.pending.delete(settled);
  }
}

/**
 * Register work that must land before anything from this turn reaches the
 * frontend.
 *
 * Like {@link chatDefer} the work starts immediately and is never awaited by
 * the hook that registered it, so it runs alongside the model and costs no
 * time to first token. Unlike `chat.defer`, the output stream waits for it:
 * no chunk of the answer is written to the session until it settles. That
 * makes it the right home for a write the next page load has to see (a
 * conversation row, a message insert), because a reader that can see the
 * answer can also see what the write persisted.
 *
 * Reach for `chat.defer` instead when the timing does not matter for a
 * reload: analytics, audit logs, search-index updates.
 *
 * This is not a consistency barrier for the turn. The work is still in flight
 * while the model runs, so a tool, a `prepareStep`, or anything else executing
 * during the turn can still read the state as it was before the write. It
 * orders the write against what the frontend can see, nothing more. When the
 * turn's own code has to read the write back, `await` it instead and accept
 * the cost.
 *
 * A write registered here that fails, or outlasts the internal timeout, lets
 * the stream through rather than stalling the conversation.
 *
 * @example
 * ```ts
 * onTurnStart: async ({ chatId, uiMessages }) => {
 *   chat.deferBeforeOutput(
 *     db.chat.update({ where: { id: chatId }, data: { messages: uiMessages } })
 *   );
 * },
 * ```
 */
function chatDeferBeforeOutput(promiseOrFn: Promise<unknown> | (() => Promise<unknown>)): void {
  const gate = locals.get(chatOutGateKey);
  const work = typeof promiseOrFn === "function" ? promiseOrFn() : promiseOrFn;
  if (!gate || gate.open) return;
  gate.pending.add(work);
}

function gateWriterOptions<T>(options: WriterStreamOptions<T>): WriterStreamOptions<T> {
  return {
    ...options,
    execute: async (api) => {
      await awaitChatOutGate();
      return await options.execute(api);
    },
  };
}

function gateOutStream<T>(value: AsyncIterable<T> | ReadableStream<T>): AsyncIterable<T> {
  return (async function* () {
    await awaitChatOutGate();
    if (isReadableStream(value)) {
      const reader = (value as ReadableStream<T>).getReader();
      try {
        while (true) {
          const { done, value: chunk } = await reader.read();
          if (done) break;
          yield chunk as T;
        }
      } finally {
        reader.releaseLock();
      }
    } else {
      yield* value as AsyncIterable<T>;
    }
  })();
}

const chatStream: RealtimeDefinedStream<UIMessageChunk> = {
  // Stable opaque label for the run-scoped `RealtimeDefinedStream` shape.
  // `chatStream` is backed by the Session's `.out` channel — this id is
  // not the real addressing key (the session is). Kept as a literal so
  // the facade type stays satisfied without re-introducing a top-level
  // constant; dashboards/telemetry that already read "chat" keep working.
  id: "chat",
  pipe(value, options) {
    const { target: _target, ...sessionOptions } = (options ?? {}) as PipeStreamOptions;
    return getChatSession().out.pipe<UIMessageChunk>(
      gateOutStream(value),
      sessionOptions as SessionPipeStreamOptions
    );
  },
  async read(_runId, options) {
    // Session channels don't need a runId — the session is the address.
    // Keep the signature for backward compatibility with the run-scoped
    // RealtimeDefinedStream shape, but ignore the argument.
    return getChatSession().out.read<UIMessageChunk>(
      options as SessionSubscribeOptions<UIMessageChunk> | undefined
    );
  },
  async append(value, options) {
    const { target: _target, ...sessionOptions } = (options ?? {}) as AppendStreamOptions;
    await awaitChatOutGate();
    return getChatSession().out.append(value, sessionOptions as SessionPipeStreamOptions);
  },
  writer(options) {
    return getChatSession().out.writer<UIMessageChunk>(gateWriterOptions(options));
  },
};

// ---------------------------------------------------------------------------
// chat.response — write data parts that persist to the response message
// ---------------------------------------------------------------------------

/**
 * Write data parts that both stream to the frontend AND persist in
 * `onTurnComplete`'s `responseMessage` and `uiMessages`.
 *
 * Non-transient data chunks (`type` starts with `data-`, no `transient: true`)
 * are accumulated in emission order into the assistant response message.
 * Transient or non-data chunks are streamed only (same as `chat.stream`).
 *
 * @example
 * ```ts
 * // Persists to responseMessage.parts
 * chat.response.write({ type: "data-handover", data: { context: summary } });
 *
 * // Transient — streams only, not in responseMessage
 * chat.response.write({ type: "data-progress", data: { percent: 50 }, transient: true });
 * ```
 */
const chatResponse = {
  /**
   * Write a single chunk. Non-transient data parts are accumulated into the
   * response message; everything else is stream-only.
   */
  write(part: UIMessageChunk): void {
    managedResponse().writeData(part);
  },
};

/** Options for {@link forwardSubAgent}. */
export type ForwardSubAgentOptions = {
  /** The parent tool call the sub-agent runs inside: `toolCallId` from the tool's `execute` options. */
  toolCallId: string;
  /**
   * How long chunks are held so they are written together. `0` writes each
   * chunk on its own.
   * @default 50
   */
  flushIntervalMs?: number;
};

/**
 * Stream a sub-agent's reply to the frontend from inside a parent tool call,
 * and resolve with the sub-agent's final message once it finishes.
 *
 * Each chunk the sub-agent streams is written once to the parent chat as a
 * transient `data-subagent` part, so the bytes written grow with the length of
 * the reply. Render it while it runs with `useSubAgentMessages` from
 * `@trigger.dev/sdk/chat/react`. The tool's output is the final message, which
 * persists with the parent's history the way a tool result always does.
 *
 * Prefer this over yielding `stream.messages()` snapshots as preliminary tool
 * results: every snapshot repeats the whole message so far, so that pattern
 * writes bytes in proportion to the square of the reply length.
 *
 * Call it inside a `chat.agent` (or `chat.customAgent`) run.
 *
 * @example
 * ```ts
 * const research = tool({
 *   description: "Delegate research to the research agent.",
 *   inputSchema: z.object({ topic: z.string() }),
 *   execute: async ({ topic }, { toolCallId, abortSignal }) => {
 *     const agent = new AgentChat<typeof researchAgent>({ agent: "research-agent" });
 *     const stream = await agent.sendMessage(topic, { abortSignal });
 *     return await chat.forwardSubAgent(stream, { toolCallId });
 *   },
 *   toModelOutput: ({ output }) => ({ type: "text", value: lastText(output) }),
 * });
 * ```
 */
async function forwardSubAgent<TUIMessage extends UIMessage = UIMessage>(
  stream: ChatStream | ReadableStream<UIMessageChunk>,
  options: ForwardSubAgentOptions
): Promise<TUIMessage | undefined> {
  const source = isReadableStream(stream)
    ? (stream as ReadableStream<UIMessageChunk>)
    : stream.stream;
  let outcome: { message: UIMessage | undefined } | { error: unknown } = { message: undefined };
  const { waitUntilComplete } = chatStream.writer({
    spanName: "forward sub-agent",
    collapsed: true,
    execute: async ({ write }) => {
      try {
        outcome = {
          message: await forwardSubAgentChunks(source, {
            toolCallId: options.toolCallId,
            flushIntervalMs: options.flushIntervalMs ?? 50,
            write,
          }),
        };
      } catch (error) {
        outcome = { error };
      }
    },
  });
  await waitUntilComplete();
  if ("error" in outcome) throw outcome.error;
  return outcome.message as TUIMessage | undefined;
}

// ---------------------------------------------------------------------------
// ChatWriter — stream writer for callbacks
// ---------------------------------------------------------------------------

/**
 * A stream writer passed to chat lifecycle callbacks (`onPreload`, `onChatStart`,
 * `onTurnStart`, `onTurnComplete`, `onCompacted`).
 *
 * Write custom `UIMessageChunk` parts (e.g. `data-*` parts) directly to the chat
 * stream without the ceremony of `chat.stream.writer({ execute })`.
 *
 * The writer is lazy — no stream overhead if you don't call `write()` or `merge()`.
 *
 * @example
 * ```ts
 * onTurnStart: async ({ writer }) => {
 *   writer.write({ type: "data-status", data: { loading: true } });
 * },
 * onTurnComplete: async ({ writer, uiMessages }) => {
 *   writer.write({ type: "data-analytics", data: { messageCount: uiMessages.length } });
 * },
 * ```
 */
export type ChatWriter = {
  /** Write a single UIMessageChunk to the chat stream. */
  write(part: UIMessageChunk): void;
  /** Merge another stream's chunks into the chat stream. */
  merge(stream: ReadableStream<UIMessageChunk>): void;
};

/**
 * Creates a lazy ChatWriter that only opens a realtime stream on first use.
 * Call `flush()` after the callback returns to await stream completion.
 * @internal
 */
function createLazyChatWriter(): { writer: ChatWriter; flush: () => Promise<void> } {
  return createOrderedChatWriter(
    () => (locals.get(chatManagedResponseActiveKey) ? managedResponse() : undefined),
    async (stream) => {
      const { waitUntilComplete } = chatStream.pipe(stream, {
        collapsed: true,
        spanName: "callback writer",
      });
      await waitUntilComplete();
    }
  );
}

/**
 * Runs a callback with a lazy ChatWriter, flushing the stream after completion.
 * @internal
 */
async function withChatWriter<T>(fn: (writer: ChatWriter) => Promise<T> | T): Promise<T> {
  const { writer, flush } = createLazyChatWriter();
  const result = await fn(writer);
  await flush();
  return result;
}

type ChatCustomAgentClientDataParser = {
  parse: (value: unknown) => Promise<unknown> | unknown;
  parseSync: (value: unknown) => unknown;
};

type ChatCustomAgentClientDataErrorHandler = (event: {
  error: unknown;
  payload: ChatTaskWirePayload;
}) => Promise<void> | void;

const CHAT_CUSTOM_AGENT_CLIENT_DATA_ERROR_TEXT = "Invalid client data";

const chatCustomAgentClientDataParserKey = locals.create<ChatCustomAgentClientDataParser>(
  "chat.customAgentClientDataParser"
);
const chatCustomAgentClientDataErrorHandlerKey =
  locals.create<ChatCustomAgentClientDataErrorHandler>("chat.customAgentClientDataErrorHandler");

function shouldValidateChatCustomAgentPayload(payload: ChatTaskWirePayload): boolean {
  return (
    payload.trigger !== "close" && locals.get(chatCustomAgentClientDataParserKey) !== undefined
  );
}

function assertChatCustomAgentSyncParseResult(result: unknown): unknown {
  if (result && typeof (result as { then?: unknown }).then === "function") {
    void Promise.resolve(result).catch(() => {});
    throw new Error(
      "chat.messages.peek() cannot validate clientData with an asynchronous schema. " +
        "Use chat.messages.once(), chat.messages.wait(), or chat.messages.waitWithIdleTimeout()."
    );
  }
  return result;
}

function getChatCustomAgentSyncSchemaParseFn(schema: TaskSchema): (value: unknown) => unknown {
  const parser = schema as any;

  if (typeof parser === "function" && typeof parser.assert === "function") {
    return parser.assert.bind(parser);
  }

  if (typeof parser === "function") {
    return (value) => assertChatCustomAgentSyncParseResult(parser(value));
  }

  if (typeof parser.parse === "function") {
    return (value) => assertChatCustomAgentSyncParseResult(parser.parse(value));
  }

  if (typeof parser.validateSync === "function") {
    return parser.validateSync.bind(parser);
  }

  if (typeof parser.create === "function") {
    return parser.create.bind(parser);
  }

  if (typeof parser.assert === "function") {
    return (value) => {
      parser.assert(value);
      return value;
    };
  }

  return () => {
    throw new Error(
      "chat.messages.peek() cannot validate clientData with this schema. " +
        "Use chat.messages.once(), chat.messages.wait(), or chat.messages.waitWithIdleTimeout()."
    );
  };
}

async function writeChatCustomAgentClientDataErrorToStream(
  payload: ChatTaskWirePayload
): Promise<void> {
  try {
    await withChatWriter((writer) => {
      writer.write({
        type: "error",
        errorText: CHAT_CUSTOM_AGENT_CLIENT_DATA_ERROR_TEXT,
      } as any);
    });
    await chatWriteTurnComplete();
  } catch (signalError) {
    logger.warn("chat.customAgent: failed to report clientData validation error", {
      chatId: payload.chatId,
      trigger: payload.trigger,
      error: signalError instanceof Error ? signalError.message : String(signalError),
    });
  }
}

async function reportChatCustomAgentClientDataError(
  payload: ChatTaskWirePayload,
  error: unknown,
  options: { writeToStream: boolean; callHandler?: boolean }
): Promise<void> {
  const errorText =
    error instanceof Error && error.message ? error.message : "An unexpected error occurred";
  logger.warn("chat.customAgent: clientData validation failed", {
    chatId: payload.chatId,
    trigger: payload.trigger,
    error: errorText,
  });

  const errorHandler =
    options.callHandler === false
      ? undefined
      : locals.get(chatCustomAgentClientDataErrorHandlerKey);
  if (errorHandler) {
    try {
      await errorHandler({ error, payload });
    } catch (handlerError) {
      logger.warn("chat.customAgent: clientData validation error handler failed", {
        chatId: payload.chatId,
        trigger: payload.trigger,
        error: handlerError instanceof Error ? handlerError.message : String(handlerError),
      });
    }
  }

  if (!options.writeToStream) {
    return;
  }
  await writeChatCustomAgentClientDataErrorToStream(payload);
}

type ChatCustomAgentPayloadValidationResult<TPayload extends ChatTaskWirePayload> =
  | { ok: true; payload: TPayload }
  | { ok: false; error: unknown };

async function parseChatCustomAgentPayload<TPayload extends ChatTaskWirePayload>(
  payload: TPayload
): Promise<ChatCustomAgentPayloadValidationResult<TPayload>> {
  const parser = locals.get(chatCustomAgentClientDataParserKey);
  if (!parser || payload.trigger === "close") {
    return { ok: true, payload };
  }

  try {
    const metadata = await parser.parse(payload.metadata);
    return { ok: true, payload: { ...payload, metadata } };
  } catch (error) {
    return { ok: false, error };
  }
}

async function validateChatCustomAgentPayload<TPayload extends ChatTaskWirePayload>(
  payload: TPayload,
  options: { writeErrorToStream?: boolean } = {}
): Promise<ChatCustomAgentPayloadValidationResult<TPayload>> {
  const result = await parseChatCustomAgentPayload(payload);
  if (!result.ok) {
    await reportChatCustomAgentClientDataError(payload, result.error, {
      writeToStream: options.writeErrorToStream ?? true,
    });
  }
  return result;
}

function validateChatCustomAgentPayloadSync<TPayload extends ChatTaskWirePayload>(
  payload: TPayload
): TPayload {
  const parser = locals.get(chatCustomAgentClientDataParserKey);
  if (!parser || payload.trigger === "close") {
    return payload;
  }

  try {
    return { ...payload, metadata: parser.parseSync(payload.metadata) };
  } catch (error) {
    logger.warn("chat.customAgent: clientData validation failed in chat.messages.peek()", {
      chatId: payload.chatId,
      trigger: payload.trigger,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

// `ChatTaskWirePayload` and `ChatInputChunk` live in `./ai-shared.ts` so
// browser bundles (which import them via `chat-client.ts` / `chat.ts`)
// can pull the types without dragging `ai.ts` into the client graph.
// Re-exported here so `@trigger.dev/sdk/ai` consumers see them.

/**
 * The payload shape passed to the `chatAgent` run function.
 *
 * - `messages` contains model-ready messages (converted via `convertToModelMessages`) —
 *   pass these directly to `streamText`.
 * - `clientData` contains custom data from the frontend (the `metadata` field from `sendMessage()`).
 *
 * The backend accumulates the full conversation history across turns, so the frontend
 * only needs to send new messages after the first turn.
 */
export type ChatTaskPayload<TClientData = unknown> = {
  /** Model-ready messages — pass directly to `streamText({ messages })`. */
  messages: ModelMessage[];

  /** The unique identifier for the chat session */
  chatId: string;

  /**
   * The trigger type:
   * - `"submit-message"`: A new user message
   * - `"regenerate-message"`: Regenerate the last assistant response
   * - `"preload"`: Run was preloaded before the first message (only on turn 0)
   * - `"action"`: A typed action from the frontend (see `actionSchema` + `onAction`).
   *   The action has already been applied before `run()` fires — check `trigger === "action"`
   *   to short-circuit the LLM call when an action doesn't need a response.
   * - `"close"`: The chat session is being closed (internal; `run()` is not called).
   */
  trigger: "submit-message" | "regenerate-message" | "preload" | "action" | "action-turn" | "close";

  /** The ID of the message to regenerate (only for `"regenerate-message"`) */
  messageId?: string;

  /** Custom data from the frontend (passed via `metadata` on `sendMessage()` or the transport). */
  clientData?: TClientData;

  /** Whether this run is continuing an existing chat (previous run timed out or was cancelled). False for brand new chats. */
  continuation: boolean;
  /** The run ID of the previous run (only set when `continuation` is true). */
  previousRunId?: string;
  /** Whether this run was preloaded before the first message. */
  preloaded: boolean;
  /**
   * The friendlyId of the Session primitive backing this chat. Use with
   * `sessions.open(sessionId)` when you need direct access to the session's
   * `.in` / `.out` channels outside the hooks the agent already wires for
   * you. Undefined only for legacy transports that predate the sessions
   * migration.
   */
  sessionId?: string;
};

/**
 * Abort signals provided to the `chatAgent` run function.
 */
export type ChatTaskSignals = {
  /** Combined signal — fires on run cancel OR stop generation. Pass to `streamText`. */
  signal: AbortSignal;
  /** Fires only when the run is cancelled, expired, or exceeds maxDuration. */
  cancelSignal: AbortSignal;
  /** Fires only when the frontend stops generation for this turn (per-turn, reset each turn). */
  stopSignal: AbortSignal;
};

/**
 * The full payload passed to a `chatAgent` run function.
 * Extends `ChatTaskPayload` (the wire payload) with abort signals.
 */
export type ChatTaskRunPayload<
  TClientData = unknown,
  TTools extends ToolSet = ToolSet,
> = ChatTaskPayload<TClientData> &
  ChatTaskSignals & {
    /**
     * Task run context — same object as the `ctx` passed to a standard `task({ run })` handler’s second argument.
     * Use for tags, metadata, parent run links, or any API that needs the full run record.
     */
    ctx: TaskRunContext;
    /**
     * `streamText` with this agent's managed options already applied: the
     * prompt from `chat.prompt.set()`, the skill tools, telemetry, and the
     * `prepareStep` that delivers steering, compaction and injected context.
     *
     * Prefer it over importing `streamText` from `ai`. The imported one takes
     * none of that unless you spread `chat.toStreamTextOptions()` yourself, and
     * forgetting the spread fails silently.
     */
    streamText: AiStreamTextFn;
    /** Token usage from the previous turn. Undefined on turn 0. */
    previousTurnUsage?: LanguageModelUsage;
    /** Cumulative token usage across all completed turns so far. */
    totalUsage: LanguageModelUsage;
    /**
     * The resolved tool set for this turn, the same `tools` you declared on
     * `chat.agent({ tools })` (or the result of the per-turn `tools` function).
     * Pass straight to `streamText({ tools })` so you don't redeclare them:
     *
     * ```ts
     * run: ({ messages, tools, signal }) =>
     *   streamText({ model, messages, tools, abortSignal: signal })
     * ```
     *
     * Declaring `tools` on the config is also what lets the SDK re-run each
     * tool's `toModelOutput` when it re-converts prior-turn history (see the
     * `tools` option on `chat.agent`). Empty object when no `tools` were declared.
     */
    tools: TTools;
    /**
     * Present for a channel turn whose connector supports reactions or defines a `surface()`. Lets the
     * agent react to the triggering message (e.g. `channel.react("white_check_mark")`) and use the
     * connector's helpers (cast to the connector's exported surface type).
     */
    channel?: ChannelRunSurface;
  };

// Input streams for bidirectional chat communication
//
// Both `messagesInput` and `stopInput` are thin facades over the current
// run's Session `.in` channel. The Session carries a single tagged stream
// (`ChatInputChunk`); these facades filter by `kind` so existing call
// sites (both internal and exposed via `chat.messages` / `chat.createStopSignal`)
// keep their original shape. Each accessor resolves the session handle
// lazily via `getChatSession()` so the module-level references stay
// compatible with the pre-migration wiring.
/**
 * One message record delivered through {@link chat.messages}.
 *
 * `id` is the append's stable idempotency key and `seqNum` is its monotonic
 * sequence on the Session `.in` channel. Both remain stable if the record is
 * delivered again after a reconnect.
 */
export type ChatMessageRecord = Readonly<{
  id: string;
  seqNum: number;
  payload: ChatTaskWirePayload;
}>;

export type ChatMessages = RealtimeDefinedInputStream<ChatTaskWirePayload> & {
  /** Whether the local buffer head is a message that can be consumed immediately. */
  hasPending(): Promise<boolean>;
  /** Consume one message record, or return `undefined` when the optional timeout elapses. */
  next(options?: { timeoutInSeconds?: number }): Promise<ChatMessageRecord | undefined>;
};

/**
 * Read one record from a route, suspending the run if nothing is there yet.
 *
 * The wake and the read are separate steps: the channel wakes the run, then the
 * router hands over whatever it routed. Nothing else can take the record in
 * between, which is what keeps the published cursors and the delivered record
 * in agreement.
 * @internal
 */
async function waitOnChatRoute<T>(
  route: string,
  options: {
    idleTimeoutInSeconds?: number;
    timeout?: string;
    spanName?: string;
    skipSuspend?: boolean;
    onSuspend?: () => Promise<void> | void;
    onResume?: () => Promise<void> | void;
  }
): Promise<{ ok: true; output: T; record: SessionStreamRecord } | { ok: false; error?: Error }> {
  const router = chatInputRouter();
  const session = getChatSession();

  return tracer.startActiveSpan(
    options.spanName ?? `chat.${route}.wait()`,
    async (span) => {
      const idleMs = (options.idleTimeoutInSeconds ?? 0) * 1000;
      if (idleMs > 0) {
        const warm = await traceSessionIdle(session.id, idleMs / 1000, () =>
          router.next(route, { timeoutMs: idleMs })
        );
        if (warm) {
          span.setAttribute("wait.resolved", "idle");
          return { ok: true as const, output: warm.data as T, record: warm };
        }
      } else {
        const buffered = await router.next(route, { timeoutMs: 0 });
        if (buffered) {
          span.setAttribute("wait.resolved", "buffered");
          return { ok: true as const, output: buffered.data as T, record: buffered };
        }
      }

      if (options.skipSuspend) {
        span.setAttribute("wait.resolved", "skipped");
        return {
          ok: false as const,
          error: new Error("Idle timeout elapsed and skipSuspend is set"),
        };
      }

      if (options.onSuspend) await options.onSuspend();

      span.setAttribute("wait.resolved", "suspended");
      const result = await waitForChatRouteAfterIdle(router, route, {
        timeout: options.timeout,
        wake: async (timeout, lastSeqNum) => {
          span.setAttribute("wait.lastSeqNum", lastSeqNum ?? -1);
          return session.in.awaitWake({ timeout, lastSeqNum });
        },
      });

      if (!result.ok) {
        span.recordException(result.error);
        return result;
      }

      if (options.onResume) await options.onResume();
      return { ok: true as const, output: result.record.data as T, record: result.record };
    },
    {
      attributes: {
        [SemanticInternalAttributes.STYLE_ICON]: "sessions",
        session: session.id,
        io: "in",
        route,
      },
    }
  );
}

type ChatMessageSubscription = {
  off: () => void;
};

/**
 * Raw `.in` message delivery, with no client-data validation.
 *
 * Sits directly on the router's `messages` route, so a record handed to the
 * handler is consumed and the resume floor is free to advance past it.
 */
function subscribeToRawChatMessages(
  handler: (payload: ChatTaskWirePayload) => unknown
): ChatMessageSubscription {
  return chatInputRouter().on(CHAT_ROUTE_MESSAGES, (record) => {
    const chunk = record.data as Extract<ChatInputChunk, { kind: "message" }>;
    void Promise.resolve(handler(chunk.payload)).catch(() => {});
  });
}

/**
 * Message delivery with client-data validation in front of it.
 *
 * Parses are chained so payloads are validated in wire order, which is the
 * point of the feature: a later message must not be validated against state a
 * earlier one has not established yet.
 *
 * The handler is dispatched but **not** awaited by that chain. Awaiting it
 * would serialise user code, so one slow or never-resolving handler would stall
 * delivery of every later message, and only when a schema is declared. Raw
 * delivery has always been fire-and-forget, so awaiting here would also make
 * handler concurrency differ between the validated and unvalidated paths for no
 * stated reason.
 *
 * `off()` detaches from the router but does not cancel work already chained:
 * the parse chain is a live promise chain and runs to completion on its own, so
 * a frame that arrives just before a turn closes is still parsed and a failure
 * is still reported (through the `!active` branch). Nothing therefore has to
 * wait on it, which is why no `drain()` hook is exposed. The one uncovered edge
 * is a parse still in flight when the task itself returns, where teardown can
 * cut the report short; give this a bounded wait at the run-end boundary rather
 * than an unbounded one, since the chain awaits a user-supplied schema.
 */
function subscribeToValidatedChatMessages(
  handler: (payload: ChatTaskWirePayload, isActive: () => boolean) => unknown,
  options: {
    onAfterOff?: (payload: ChatTaskWirePayload) => unknown;
    onInvalidAfterOff?: (payload: ChatTaskWirePayload, error: unknown) => unknown;
  } = {}
): ChatMessageSubscription {
  let active = true;
  let delivery = Promise.resolve();
  const subscription = subscribeToRawChatMessages((payload) => {
    delivery = delivery
      .then(async () => {
        const result = await parseChatCustomAgentPayload(payload);
        if (!result.ok) {
          if (active) {
            // Completing the turn here could close an active response.
            await reportChatCustomAgentClientDataError(payload, result.error, {
              writeToStream: false,
            });
          } else if (options.onInvalidAfterOff) {
            await options.onInvalidAfterOff(payload, result.error);
          } else {
            // The subscription was removed while parsing. Keep the failure
            // observable without invoking a user callback after off().
            await reportChatCustomAgentClientDataError(payload, result.error, {
              writeToStream: false,
              callHandler: false,
            });
          }
          return;
        }
        if (active) {
          void Promise.resolve(handler(result.payload, () => active)).catch(() => {});
        } else {
          void Promise.resolve(options.onAfterOff?.(result.payload)).catch(() => {});
        }
      })
      .catch(() => {});
  });

  return {
    off() {
      active = false;
      subscription.off();
    },
  };
}

/**
 * Validated delivery that does **not** consume.
 *
 * The steering path must observe rather than take: a record it does not inject
 * has to stay queued so a later turn answers it. Validation still runs in wire
 * order in front of the handler, so `clientData` is parsed before steering code
 * sees it, and a frame whose parse finishes after the turn closed needs no
 * buffer of its own, because the record was never removed from the channel.
 */
function observeValidatedChatMessages(
  /**
   * Receives the observed record's own `seqNum`. It is passed per record rather
   * than tracked outside, because the handler runs after an await: with two
   * frames in flight a shared slot already holds the newer sequence by the time
   * the older frame's parse resolves, and the steering queue would then take
   * the wrong record off the channel.
   */
  handler: (payload: ChatTaskWirePayload, seqNum: number, isActive: () => boolean) => unknown
): ChatMessageSubscription {
  let active = true;
  let delivery = Promise.resolve();
  const claims =
    locals.get(chatObserverClaimedSeqNumsKey) ??
    new Map<number, { released: Promise<void>; release: () => void }>();
  locals.set(chatObserverClaimedSeqNumsKey, claims);

  const subscription = chatInputRouter().observe(CHAT_ROUTE_MESSAGES, (record) => {
    const payload = (record.data as Extract<ChatInputChunk, { kind: "message" }>).payload;
    const seqNum = record.seqNum;
    /**
     * Claimed synchronously, before any await, so a read cannot validate the
     * same record. The promise lets a read wait for the outcome rather than
     * spin on a record it is not allowed to take.
     */
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    claims.set(record.seqNum, { released, release });
    const releaseClaim = () => {
      claims.delete(record.seqNum);
      release();
    };
    delivery = delivery
      .then(async () => {
        const result = await parseChatCustomAgentPayload(payload);
        if (!result.ok) {
          /**
           * Reported once, then taken off the channel.
           *
           * Observing does not consume, so without this the record would be
           * read again by the next turn and parsed a second time, firing a
           * user-supplied schema and reporting the same failure twice. A frame
           * that fails validation is never going to be answered by this run or
           * a later one, so removing it loses nothing that was still owed.
           */
          const timing = locals.get(chatCustomAgentClientDataErrorTimingKey) ?? "turn-end";
          const writeNow = timing === "arrival" || !active;
          await reportChatCustomAgentClientDataError(payload, result.error, {
            writeToStream: writeNow,
          });
          if (!writeNow) {
            const deferred = locals.get(chatCustomAgentDeferredClientDataErrorsKey) ?? [];
            deferred.push(payload);
            locals.set(chatCustomAgentDeferredClientDataErrorsKey, deferred);
          }
          // Drop the record: an invalid frame is never answered, by this run or
          // a later one. Released so a waiting read stops waiting, finds it
          // gone, and goes back to waiting for the next message.
          chatInputRouter().take(CHAT_ROUTE_MESSAGES, record.seqNum);
          releaseClaim();
          return;
        }

        // Valid, so release. The record is still queued, and whichever comes
        // first, an injection or a later turn's read, now owns it.
        releaseClaim();
        void Promise.resolve(handler(result.payload, seqNum, () => active)).catch(() => {});
      })
      .catch(() => {});
  });

  return {
    off() {
      active = false;
      subscription.off();
    },
  };
}

/**
 * Whether a record is currently owned by the validating observer.
 *
 * A read that pulls one puts it back and keeps waiting, so the observer's parse
 * stays the only one and the record is not consumed out from under it.
 */
function observerClaimFor(record: SessionStreamRecord): Promise<void> | undefined {
  return locals.get(chatObserverClaimedSeqNumsKey)?.get(record.seqNum)?.released;
}

const messagesInput: ChatMessages = {
  id: "chat-messages",
  on(handler) {
    if (!locals.get(chatCustomAgentClientDataParserKey)) {
      return subscribeToRawChatMessages(handler);
    }

    const deliver = (payload: ChatTaskWirePayload) => handler(payload);
    return subscribeToValidatedChatMessages(deliver, { onAfterOff: deliver });
  },
  once(options) {
    return new InputStreamOncePromise<ChatTaskWirePayload>((resolve, reject) => {
      /**
       * Same skip-and-wait rule as `waitWithIdleTimeout`: a payload that fails
       * validation is reported and not surfaced. The timeout is a total budget
       * across retries, so skipping a frame cannot extend the wait forever.
       */
      const deadline =
        options?.timeoutMs === undefined ? undefined : Date.now() + options.timeoutMs;
      const take = () => {
        chatInputRouter()
          .next(CHAT_ROUTE_MESSAGES, {
            timeoutMs: deadline === undefined ? undefined : Math.max(0, deadline - Date.now()),
          })
          .then(async (record) => {
            if (!record) {
              resolve({
                ok: false,
                error: new InputStreamTimeoutError("chat-messages", options?.timeoutMs ?? 0),
              });
              return;
            }
            const claim = observerClaimFor(record);
            if (claim) {
              chatInputRouter().untake(CHAT_ROUTE_MESSAGES, record);
              await claim;
              take();
              return;
            }
            const payload = (record.data as Extract<ChatInputChunk, { kind: "message" }>).payload;
            if (!shouldValidateChatCustomAgentPayload(payload)) {
              resolve({ ok: true, output: payload });
              return;
            }
            const validated = await validateChatCustomAgentPayload(payload);
            if (validated.ok) {
              resolve({ ok: true, output: validated.payload });
              return;
            }
            take();
          }, reject);
      };
      take();
    });
  },
  peek() {
    const record = chatInputRouter().peek(CHAT_ROUTE_MESSAGES);
    if (!record) return undefined;
    const payload = (record.data as Extract<ChatInputChunk, { kind: "message" }>).payload;
    return validateChatCustomAgentPayloadSync(payload);
  },
  async hasPending() {
    return chatInputRouter().hasPending(CHAT_ROUTE_MESSAGES);
  },
  async next(options) {
    const timeoutInSeconds = options?.timeoutInSeconds;
    if (
      timeoutInSeconds !== undefined &&
      (!Number.isFinite(timeoutInSeconds) || timeoutInSeconds < 0)
    ) {
      throw new TypeError(
        "chat.messages.next() timeoutInSeconds must be a finite non-negative number"
      );
    }

    // Consuming read, so it takes the same claim-and-validate path as the other
    // reads: a record the observer still owns is put back and awaited, and an
    // invalid payload is reported and skipped rather than surfaced raw.
    const totalMs = timeoutInSeconds === undefined ? undefined : timeoutInSeconds * 1000;
    /**
     * The caller's timeout is a total budget, not a per-attempt one. Skipping an
     * invalid frame must not buy another full wait, or a client sending invalid
     * frames faster than the timeout would keep the read blocked indefinitely
     * and it would never return.
     */
    const deadline = totalMs === undefined ? undefined : Date.now() + totalMs;

    while (true) {
      const record = await chatInputRouter().next(CHAT_ROUTE_MESSAGES, {
        timeoutMs: deadline === undefined ? undefined : Math.max(0, deadline - Date.now()),
      });
      if (!record) return undefined;

      const claim = observerClaimFor(record);
      if (claim) {
        chatInputRouter().untake(CHAT_ROUTE_MESSAGES, record);
        await claim;
        continue;
      }

      const chunk = record.data as Extract<ChatInputChunk, { kind: "message" }>;
      if (!shouldValidateChatCustomAgentPayload(chunk.payload)) {
        chatPayloadArrived(chunk.payload, record.seqNum);
        return { id: record.id, seqNum: record.seqNum, payload: chunk.payload };
      }
      const validated = await validateChatCustomAgentPayload(chunk.payload);
      if (validated.ok) {
        chatPayloadArrived(validated.payload, record.seqNum);
        return { id: record.id, seqNum: record.seqNum, payload: validated.payload };
      }
    }
  },
  wait(options) {
    return new ManualWaitpointPromise<ChatTaskWirePayload>(async (resolve, reject) => {
      try {
        // Same skip-and-wait rule as `waitWithIdleTimeout`, looping back into
        // the suspending wait rather than surfacing an unvalidated payload.
        while (true) {
          const result = await waitOnChatRoute<Extract<ChatInputChunk, { kind: "message" }>>(
            CHAT_ROUTE_MESSAGES,
            { timeout: options?.timeout, spanName: options?.spanName }
          );
          if (!result.ok) {
            resolve({ ok: false, error: result.error ?? new Error("Timed out") });
            return;
          }
          const claim = observerClaimFor(result.record);
          if (claim) {
            chatInputRouter().untake(CHAT_ROUTE_MESSAGES, result.record);
            await claim;
            continue;
          }
          const payload = result.output.payload;
          if (!shouldValidateChatCustomAgentPayload(payload)) {
            chatPayloadArrived(payload, result.record.seqNum);
            resolve({ ok: true, output: payload });
            return;
          }
          const validated = await validateChatCustomAgentPayload(payload);
          if (validated.ok) {
            chatPayloadArrived(validated.payload, result.record.seqNum);
            resolve({ ok: true, output: validated.payload });
            return;
          }
        }
      } catch (error) {
        reject(error);
      }
    });
  },
  async waitWithIdleTimeout(options) {
    /**
     * A payload that fails client-data validation is reported and skipped
     * rather than surfaced, so the caller never sees an unvalidated
     * `clientData`. The loop waits for the next message instead of returning an
     * error, which keeps a single bad client send from ending the turn.
     */
    while (true) {
      const result = await waitOnChatRoute<Extract<ChatInputChunk, { kind: "message" }>>(
        CHAT_ROUTE_MESSAGES,
        options
      );
      if (!result.ok) return { ok: false, error: result.error };

      const claim = observerClaimFor(result.record);
      if (claim) {
        chatInputRouter().untake(CHAT_ROUTE_MESSAGES, result.record);
        await claim;
        continue;
      }
      const payload = result.output.payload;
      if (!shouldValidateChatCustomAgentPayload(payload)) {
        chatPayloadArrived(payload, result.record.seqNum);
        return { ok: true, output: payload };
      }
      const validated = await validateChatCustomAgentPayload(payload);
      if (validated.ok) {
        chatPayloadArrived(validated.payload, result.record.seqNum);
        return { ok: true, output: validated.payload };
      }
    }
  },
  async send(_runId, data, options) {
    await getChatSession().in.send(
      { kind: "message", payload: data } satisfies ChatInputChunk,
      options?.requestOptions
    );
  },
};

const stopInput: RealtimeDefinedInputStream<{ stop: true; message?: string }> = {
  id: "chat-stop",
  on(handler) {
    return chatInputRouter().on(CHAT_ROUTE_STOP, (record) => {
      const chunk = record.data as Extract<ChatInputChunk, { kind: "stop" }>;
      void Promise.resolve(handler({ stop: true, message: chunk.message })).catch(() => {});
    });
  },
  once(options) {
    return new InputStreamOncePromise<{ stop: true; message?: string }>((resolve, reject) => {
      chatInputRouter()
        .next(CHAT_ROUTE_STOP, { timeoutMs: options?.timeoutMs })
        .then((record) => {
          if (!record) {
            resolve({
              ok: false,
              error: new InputStreamTimeoutError("chat-stop", options?.timeoutMs ?? 0),
            });
            return;
          }
          const chunk = record.data as Extract<ChatInputChunk, { kind: "stop" }>;
          resolve({ ok: true, output: { stop: true, message: chunk.message } });
        }, reject);
    });
  },
  peek() {
    const record = chatInputRouter().peek(CHAT_ROUTE_STOP);
    if (!record) return undefined;
    const chunk = record.data as Extract<ChatInputChunk, { kind: "stop" }>;
    return { stop: true, message: chunk.message };
  },
  wait(options) {
    return new ManualWaitpointPromise<{ stop: true; message?: string }>(async (resolve, reject) => {
      try {
        const result = await waitOnChatRoute<Extract<ChatInputChunk, { kind: "stop" }>>(
          CHAT_ROUTE_STOP,
          { timeout: options?.timeout, spanName: options?.spanName }
        );
        resolve(
          result.ok
            ? { ok: true, output: { stop: true, message: result.output.message } }
            : { ok: false, error: result.error ?? new Error("Timed out") }
        );
      } catch (error) {
        reject(error);
      }
    });
  },
  async waitWithIdleTimeout(options) {
    const result = await waitOnChatRoute<Extract<ChatInputChunk, { kind: "stop" }>>(
      CHAT_ROUTE_STOP,
      options
    );
    return result.ok
      ? { ok: true as const, output: { stop: true, message: result.output.message } }
      : { ok: false as const, error: result.error };
  },
  async send(_runId, data, options) {
    await getChatSession().in.send(
      { kind: "stop", message: data?.message } satisfies ChatInputChunk,
      options?.requestOptions
    );
  },
};

/**
 * Signal received by a `handover-prepare` agent run waiting on
 * `session.in`. Either the customer's first-turn `streamText` finished
 * with pending tool calls (`"handover"` — agent picks up from tool
 * execution), or it finished pure-text (`"handover-skip"` — agent
 * exits cleanly without making an LLM call).
 *
 * Returned by `chat.waitForHandover()` for custom-agent loops.
 */
export type HandoverSignal =
  | {
      kind: "handover";
      partialAssistantMessage: ModelMessage[];
      messageId?: string;
      /**
       * Whether the customer's step 1 is the final response. When
       * true, the agent's turn loop runs hooks but skips the LLM
       * call (the partial IS the response). When false, the agent
       * runs `streamText` which executes pending tool-calls via the
       * approval round and continues from step 2.
       */
      isFinal: boolean;
    }
  | { kind: "handover-skip" };

/**
 * Internal facade for waiting on the handover signal. Mirrors
 * `messagesInput` / `stopInput` so the wait paths and tracing
 * attributes stay consistent across all input-stream branches.
 * @internal
 */
const handoverInput = {
  async waitWithIdleTimeout(options: {
    idleTimeoutInSeconds: number;
    timeout?: string;
    spanName?: string;
    skipSuspend?: boolean;
  }) {
    const result = await waitOnChatRoute<HandoverSignal>(CHAT_ROUTE_HANDOVER, options);
    return result.ok ? { ok: true as const, output: result.output } : result;
  },
};

/**
 * Wait for a `chat.headStart` handover signal inside a custom-agent loop or
 * `chat.createSession`. Returns:
 * - `null` — this run is not a `handover-prepare` boot, or the wait idled out /
 *   the warm handler crashed before signaling. Treat as "no handover".
 * - `{ kind: "handover-skip" }` — the warm handler aborted; exit without a turn.
 * - `{ kind: "handover", partialAssistantMessage, messageId?, isFinal }` — splice
 *   the partial (`chat.MessageAccumulator.applyHandover`) and, when `isFinal` is
 *   false, fall through to `streamText` to run the handed-over tool round.
 *
 * For the common case prefer `accumulator.consumeHandover()`, which also seeds
 * `payload.headStartMessages` and applies the partial for you.
 *
 * Safe to call at any point in turn 0: the handover signal has its own route,
 * so a message facade waiting at the same time cannot take it.
 */
async function waitForHandover(options: {
  /** The run's wire payload (only `trigger` / `idleTimeoutInSeconds` are read). */
  payload: { trigger?: string; idleTimeoutInSeconds?: number };
  idleTimeoutInSeconds?: number;
  timeout?: string;
  spanName?: string;
}): Promise<HandoverSignal | null> {
  if (options.payload.trigger !== "handover-prepare") return null;
  try {
    const result = await handoverInput.waitWithIdleTimeout({
      idleTimeoutInSeconds:
        options.idleTimeoutInSeconds ?? options.payload.idleTimeoutInSeconds ?? 60,
      timeout: options.timeout,
      spanName: options.spanName ?? "waiting for handover signal",
    });
    // Non-ok = idle timeout or the warm handler crashed without signaling.
    if (!result.ok) return null;
    return result.output;
  } finally {
    chatInputRouter().clearRoute(CHAT_ROUTE_HANDOVER);
  }
}

/**
 * Everything `session.in` carries, and what happens to each kind.
 *
 * A route's two properties are what make the resume protocol derivable rather
 * than hand-maintained. `messages` is replayable because losing a user message
 * is data loss. `stop` is neither queued nor replayable: it only means anything
 * to the turn that is live when it lands, and a replayed one would abort
 * whichever turn happened to be running. `handover` is queued but not
 * replayable, because it can arrive before its consumer is ready yet is
 * meaningless to any later boot.
 *
 * A kind absent from this table has no consumer, so the router discards it
 * instead of letting it park at the head of a queue.
 * @internal
 */
const CHAT_INPUT_ROUTES: SessionRouteTable = {
  kindOf: (data) => (data as ChatInputChunk | undefined)?.kind,
  routes: [
    { name: "messages", delivery: "queue", replayable: true, kinds: ["message"] },
    { name: "stop", delivery: "at-arrival", replayable: false, kinds: ["stop"] },
    {
      name: "handover",
      delivery: "queue",
      replayable: false,
      kinds: ["handover", "handover-skip"],
    },
  ],
};

const CHAT_ROUTE_MESSAGES = "messages";
const CHAT_ROUTE_STOP = "stop";
const CHAT_ROUTE_HANDOVER = "handover";

/**
 * The `.in` router for the run this worker is currently serving.
 *
 * One slot rather than a map, because the facades have to reach the same router
 * the boot attached without depending on a locals scope being active. Tagged
 * with the run as well as the chat: a warm process is reused across runs and the
 * executor tears the channel subscription down at the end of each one, so
 * reusing a router across runs would leave the new run with no input at all. A
 * nested `chat.createSession` within the same run still shares it.
 * @internal
 */
let currentChatInputRouter:
  | { chatId: string; runId: string | undefined; router: SessionChannelRouter; attached: boolean }
  | undefined;

/**
 * Both cursors from the latest `turn-complete` on `.out`, in one scan.
 *
 * Absent for a chat whose turns predate the headers, in which case the router
 * starts from the beginning of the channel and nothing is treated as replayed.
 * @internal
 */
async function findLatestSessionInCheckpoint(chatId: string): Promise<RouterCheckpoint> {
  const apiClient = apiClientManager.clientOrThrow();
  const response = await apiClient.readSessionStreamRecords(chatId, "out");
  const checkpoint: RouterCheckpoint = {};
  for (const record of response.records) {
    if (controlSubtype(record.headers) !== TRIGGER_CONTROL_SUBTYPE.TURN_COMPLETE) continue;
    const resumeFrom = Number.parseInt(
      headerValue(record.headers, SESSION_IN_EVENT_ID_HEADER) ?? "",
      10
    );
    if (Number.isFinite(resumeFrom)) checkpoint.resumeFrom = resumeFrom;
    const appliedThrough = Number.parseInt(
      headerValue(record.headers, SESSION_IN_CONSUMED_ID_HEADER) ?? "",
      10
    );
    if (Number.isFinite(appliedThrough)) checkpoint.appliedThrough = appliedThrough;
  }
  return checkpoint;
}

/**
 * The highest `.in` sequence already on the channel at boot, above the floor.
 *
 * Everything already on the channel when a run boots is, by definition, not
 * arriving live on this run, so the channel's own tail is the end of this run's
 * replay window.
 *
 * The turn boundary's value is not enough on its own. A boundary is written when
 * a turn ends, so a control record that arrived after the last boundary is not
 * covered by it, and a boundary written by an older SDK does not carry one at
 * all. Both cases leave an already-applied record looking live.
 *
 * Bounded by `afterEventId` when a floor is known, which is the common case, so
 * the read covers the replay window rather than the conversation. An absent
 * floor means no boundary has committed a cursor yet, and the channel is still
 * short.
 *
 * Returns `undefined` if the read fails; the caller then falls back to the
 * floor, which is the previous release's behaviour.
 * @internal
 */
async function findSessionInReplayWindowEnd(
  chatId: string,
  afterSeqNum: number | undefined
): Promise<number | undefined> {
  try {
    const apiClient = apiClientManager.clientOrThrow();
    const response = await apiClient.readSessionStreamRecords(chatId, "in", {
      ...(afterSeqNum === undefined ? {} : { afterEventId: String(afterSeqNum) }),
    });
    let highest: number | undefined;
    for (const record of response.records) {
      const seqNum = typeof record.seqNum === "number" ? record.seqNum : Number.NaN;
      if (Number.isFinite(seqNum) && (highest === undefined || seqNum > highest)) {
        highest = seqNum;
      }
    }
    return highest;
  } catch {
    return undefined;
  }
}

/**
 * Attach the `.in` router for this run.
 *
 * Reads the checkpoint and subscribes in one call, so there is no window in
 * which a listener is attached before the resume cursor is seeded. Attaching
 * first would open the tail at sequence 0 and replay every record the previous
 * run already answered, which is a mistake the previous shape of this code made
 * possible and this shape does not.
 *
 * The router consumes every record at dispatch, so the channel's own buffer
 * stays empty for chat and its cursor bookkeeping never engages. Delivery,
 * ordering and the published cursors are the router's, entirely.
 * @internal
 */
async function installChatInputRouter(
  chatId: string,
  options?: {
    fallbackResumeFrom?: number;
    recoveredSeqNums?: readonly number[];
    resuming?: boolean;
    /**
     * The end of the replay window as the boot's own tail read saw it. Reading it again would put
     * a record that landed in between (a stop) inside the window, where it is dropped as replayed.
     */
    replayWindowEnd?: number;
  }
): Promise<SessionChannelRouter> {
  const entry = chatInputRouterEntry(chatId);
  if (entry.attached) return entry.router;

  let checkpoint: RouterCheckpoint = {};
  try {
    checkpoint = await findLatestSessionInCheckpoint(chatId);
  } catch (error) {
    logger.warn("chat session: session.in resume cursor lookup failed; old messages may replay", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  if (checkpoint.resumeFrom === undefined && options?.fallbackResumeFrom !== undefined) {
    checkpoint.resumeFrom = options.fallbackResumeFrom;
  }
  // Only a resuming run has a replay window. On a first boot nothing has been
  // applied by anyone, so treating what is already on the channel as replayed
  // would discard a signal that arrived before the agent got here, which is
  // exactly how a head-start handover reaches a cold run.
  const resuming = checkpoint.resumeFrom !== undefined || options?.resuming === true;
  if (resuming) {
    const replayWindowEnd =
      options?.replayWindowEnd ??
      (await findSessionInReplayWindowEnd(chatId, checkpoint.resumeFrom));
    if (replayWindowEnd !== undefined) {
      checkpoint.appliedThrough = Math.max(
        checkpoint.appliedThrough ?? replayWindowEnd,
        replayWindowEnd
      );
    }
  }

  const router = entry.router;
  router.restore(checkpoint);

  if (options?.recoveredSeqNums && options.recoveredSeqNums.length > 0) {
    router.markRecovered(options.recoveredSeqNums);
  }

  const floor = router.resumeFrom();
  if (floor !== undefined) {
    sessionStreams.setLastSeqNum(chatId, "in", floor);
    sessionStreams.setLastDispatchedSeqNum(chatId, "in", floor);
  }

  sessionStreams.onRecord(chatId, "in", (record) => {
    // The floor is the tail's `Last-Event-ID`, but a reconnect can still
    // re-deliver below it and a replayable route would re-queue it.
    if (floor !== undefined && record.seqNum <= floor) return true;
    router.ingest(sanitizeChatInputRecord(record));
    return true;
  });

  entry.attached = true;
  return router;
}

function chatInputRouterEntry(chatId: string): {
  chatId: string;
  runId: string | undefined;
  router: SessionChannelRouter;
  attached: boolean;
} {
  const runId = taskContext.ctx?.run.id;
  if (currentChatInputRouter?.chatId === chatId && currentChatInputRouter.runId === runId) {
    return currentChatInputRouter;
  }

  currentChatInputRouter = {
    chatId,
    runId,
    router: new SessionChannelRouter(CHAT_INPUT_ROUTES, {
      onDrop: (record, reason) => {
        if (reason === "unroutable" || reason === "malformed") {
          logger.warn("chat: discarded a session.in record nothing on this worker can consume", {
            reason,
            seqNum: record.seqNum,
          });
        }
      },
    }),
    attached: false,
  };
  return currentChatInputRouter;
}

/**
 * Reduce the client-supplied message on a `kind: "message"` record to what a client may send, before
 * any consumer sees it. See `sanitizeClientMessage`.
 * @internal
 */
function sanitizeChatInputRecord(record: SessionStreamRecord): SessionStreamRecord {
  const chunk = record.data as ChatInputChunk | undefined;
  if (!chunk || typeof chunk !== "object" || chunk.kind !== "message") return record;
  const payload = chunk.payload;
  if (!payload || typeof payload !== "object") return record;
  const sanitized = sanitizeClientWirePayload(payload);
  return sanitized === payload ? record : { ...record, data: { ...chunk, payload: sanitized } };
}

/** Drop the router so the next boot attaches a fresh one. @internal */
export function __resetChatInputRouterForTests(): void {
  currentChatInputRouter = undefined;
}

/** The cursors this run would publish on its next turn boundary. @internal */
export function __chatInputCheckpointForTests(): RouterCheckpoint {
  return currentChatInputRouter?.router.checkpoint() ?? {};
}

/** Test-only entry point for the turn-boundary cursor scan. @internal */
export async function __findLatestSessionInCheckpointForTests(
  chatId: string
): Promise<RouterCheckpoint> {
  return findLatestSessionInCheckpoint(chatId);
}

/**
 * This chat's router. Created on first use so a facade reached before the
 * install still shares the one the install will attach.
 * @internal
 */
function chatInputRouter(): SessionChannelRouter {
  return chatInputRouterEntry(getChatSession().id).router;
}

/**
 * Per-turn deferred promises. Registered via `chat.defer()`, awaited
 * before `onTurnComplete` fires. Reset each turn.
 * @internal
 */
const chatDeferKey = locals.create<Set<Promise<unknown>>>("chat.defer");

/**
 * Run-scoped slot holding the partial assistant message handed over by
 * `chat.handover` from a customer's first-turn `streamText`. Appended
 * to `accumulatedMessages` during turn 0 setup so `streamText` resumes
 * at tool execution. Cleared (read once) after consumption.
 * @internal
 */
const chatHandoverPartialKey = locals.create<ModelMessage[]>("chat.handoverPartial");

/**
 * Run-scoped slot holding the assistant `messageId` the customer's
 * `chat.handover` handler used for its step-1 stream. The agent reuses
 * it on the agent-side `toUIMessageStream` (and the synthesized
 * partial UIMessage in `originalMessages`) so all chunks merge into a
 * single assistant message on the browser side.
 * @internal
 */
const chatHandoverMessageIdKey = locals.create<string>("chat.handoverMessageId");
/**
 * The model messages a turn-0 head-start splice contributed to the model lane,
 * keyed by the UI message id it was synthesized under. When the agent's response
 * completes that message under the same id, this is the run to replace: the UI
 * form alone converts to something else (its pending tool calls drop out, the
 * approval round was never on it), so it cannot locate the run itself.
 */
const chatHandoverSplicedRunKey = locals.create<{ id: string; run: ModelMessage[] } | undefined>(
  "chat.handoverSplicedRun"
);

/**
 * Run-scoped slot indicating that the customer's step-1 head-start
 * response is the FINAL turn response. When true, turn 0 runs through
 * the full turn-loop hooks but SKIPS the `userRun` / `streamText`
 * call — the customer's partial already IS the response. The agent's
 * `onTurnComplete` fires with that partial so persistence + any
 * post-turn work happens normally. Cleared after consumption.
 * @internal
 */
const chatHandoverIsFinalKey = locals.create<boolean>("chat.handoverIsFinal");

/**
 * Set with {@link chatHandoverIsFinalKey} when the turn is final because the handed-over step
 * left a tool call awaiting the user's approval, not because the reply is complete. `asked` is
 * what the agent asks the user for the step's other calls.
 * @internal
 */
const chatHandoverHeldKey = locals.create<
  { asked: AskedApproval[]; settled?: SettledCall[] } | undefined
>("chat.handoverHeld");

/**
 * Set by the bound `streamText` when it held a Head Start first turn instead of calling the AI SDK:
 * a call the route approved on the user's behalf needs the user. The turn loop reads it after `run`
 * returns or throws, so the turn is held even when customer code swallowed the throw.
 * @internal
 */
const chatHandoverBoundHoldKey = locals.create<boolean>("chat.handoverBoundHold");

/**
 * A Head Start step a custom agent holds for the user: the message the browser holds, and the
 * requests the agent asks for the calls the route did not ask about itself.
 */
export type HeldHandover = {
  messageId: string;
  asked: AskedApproval[];
  /** Calls a stored copy of the reply already finished: sent to the browser as finished. */
  settled?: SettledCall[];
};

/**
 * The approval rules your own `streamText` gets, for a custom agent to hold a Head Start first turn
 * that needs the user. Pass the same ones: rules given only to your `streamText` are not covered.
 * A function rule (`toolApproval`, or a tool's `needsApproval`) holds the step without being
 * evaluated, so no context is passed here.
 */
export type HandoverApprovalRules = {
  /** The tool set your `streamText` gets: a tool's `needsApproval` gates its calls. */
  tools?: ToolSet;
  /** AI SDK 7's `toolApproval` option: a status per tool, or a function. */
  toolApproval?: unknown;
};

/**
 * Writes the approval requests of a held Head Start step to the chat stream, on the handed-over
 * message, so the browser can ask the user. `consumeHandover({ tools })` and `chat.createSession`
 * do this for you; call it after `accumulator.applyHandover(signal, { tools })` returns `held`. A
 * call the route asked about already has its request in the browser, so it is not written again.
 */
async function writeHandoverApprovals(held: HeldHandover): Promise<void> {
  const chunks = heldApprovalChunks(held.messageId, held.asked, held.settled);
  if (chunks.length === 0) return;
  const { waitUntilComplete } = chatStream.writer({
    spanName: "handover approval requests",
    collapsed: true,
    execute: ({ write }) => {
      for (const chunk of chunks) write(chunk);
    },
  });
  await waitUntilComplete();
}

/**
 * The partial of a Head Start step that a bound `streamText` already ran in this `run`: its identity,
 * kept so that a later bound call replaying the step's synthetic approvals with a tool that needs
 * approval is refused instead of run unasked. Cleared when `run` returns and at the start of every
 * turn.
 * @internal
 */
const chatHandoverRanStepKey = locals.create<ModelMessage[] | undefined>("chat.handoverRanStep");

/**
 * The partial a Head Start first turn spliced as it came, while `run` can still be asked to run its
 * approved calls: set just before `run`, taken by the first bound `streamText` whose messages carry
 * the step with tools that can run any of its calls, and cleared when `run` returns and at the start of
 * every turn. `chat.toStreamTextOptions({ tools })` is not part of the hold. A hook before `run`, or
 * a later bound call in the same `run` (a sub-agent's tools, after the handed-over calls ran), never
 * holds the step.
 * @internal
 */
const chatHandoverPendingPartialKey = locals.create<ModelMessage[] | undefined>(
  "chat.handoverPendingPartial"
);

/**
 * Build a UIMessage representation of a `chat.handover` partial so AI
 * SDK's `processUIMessageStream` can transition `tool-output-available`
 * chunks (emitted by the initial-tool-execution branch when the
 * approval round runs) onto the existing tool-call. Without this,
 * `state.message.parts` is empty when the agent's `streamText`
 * finishes, and AI SDK throws
 * `UIMessageStreamError: No tool invocation found`.
 *
 * Only the assistant message matters — the synthesized
 * `tool-approval-response` rows are AI-SDK-internal and don't need a
 * UIMessage representation. We map:
 *   - `text` parts → `{ type: "text", text }` (provider metadata is carried here and on
 *      tool-call parts of every handover, held or not, as an ordinary turn saves it, so the
 *      model call that follows sends it)
 *   - `reasoning` parts → `{ type: "reasoning", text, state: "done" }`
 *      (provider metadata carried so an Anthropic thinking signature
 *      survives a UIMessage → ModelMessage round trip)
 *   - `tool-call` parts → `{ type: "tool-${name}", toolCallId,
 *      state: "input-available", input }`; when the partial holds a call for the
 *      user, the call's approval state instead (`approval-requested`, or
 *      `approval-responded` for one the route approved with no result). A call
 *      the route already ran stays `input-available`, and its result is not saved
 *   - `tool-approval-request` parts → skipped (AI SDK derives the
 *      approval state from chunks during processing; a held partial reads it
 *      from the partial)
 *
 * @internal
 */
function synthesizeHandoverUIMessage(
  partial: ModelMessage[],
  messageId?: string
): UIMessage | undefined {
  const assistant = partial.find((m) => m.role === "assistant");
  if (!assistant || typeof assistant.content === "string") return undefined;

  // A partial that holds a call for the user keeps the approval state on every call, so the answer
  // matches a stored request and the calls that were approved already run once it arrives.
  const approvals = readHandoverApprovals(partial);
  const held = [...approvals.requests.keys()].some((id) => routeAskedRequestId(approvals, id));

  const parts: UIMessage["parts"] = [];
  for (const part of assistant.content as Array<{
    type: string;
    text?: string;
    toolCallId?: string;
    toolName?: string;
    input?: unknown;
    providerOptions?: unknown;
  }>) {
    if (part.type === "text" && typeof part.text === "string") {
      parts.push({
        type: "text",
        text: part.text,
        ...(part.providerOptions ? { providerMetadata: part.providerOptions } : {}),
      } as unknown as UIMessage["parts"][number]);
    } else if (part.type === "reasoning" && typeof part.text === "string") {
      parts.push({
        type: "reasoning",
        text: part.text,
        state: "done",
        ...(part.providerOptions ? { providerMetadata: part.providerOptions } : {}),
      } as unknown as UIMessage["parts"][number]);
    } else if (part.type === "tool-call" && part.toolCallId && part.toolName) {
      const approval = held ? handoverApprovalState(approvals, part.toolCallId) : undefined;
      parts.push({
        type: `tool-${part.toolName}`,
        toolCallId: part.toolCallId,
        ...(approval ?? { state: "input-available" }),
        input: part.input,
        ...(part.providerOptions ? { callProviderMetadata: part.providerOptions } : {}),
      } as unknown as UIMessage["parts"][number]);
    }
    // tool-approval-request parts are skipped: a call's approval state is read from the
    // partial above, and only when the partial holds a call for the user.
  }

  if (parts.length === 0) return undefined;

  // Use the customer's step-1 messageId if provided (so the agent's
  // post-handover chunks merge into the same assistant message on the
  // browser). Fall back to a fresh id only if the handover signal
  // didn't carry one.
  return {
    id: messageId ?? generateMessageId(),
    role: "assistant",
    parts,
  } as UIMessage;
}

/**
 * Bring a held handover step's tool calls into the copy of its message that a hydrated chain
 * already stores: the stored copy keeps its parts and its id, a call it lacks is added, a call
 * still pending takes the held form (so the user's answer finds its approval request), and a call
 * that already finished keeps its result. A step that holds nothing for the user (none of its
 * calls carries an approval state) leaves the stored message as it is. While the step is held, a
 * call with a stored decision and no result is asked again.
 */
function reconcileHeldHandover(stored: UIMessage, held: UIMessage): UIMessage {
  const heldCalls = new Map<string, any>();
  for (const part of held.parts as any[]) {
    if (isToolUIPart(part) && typeof part.toolCallId === "string") {
      heldCalls.set(part.toolCallId, part);
    }
  }
  const holdsForUser = [...heldCalls.values()].some(
    (part) => part.state === "approval-requested" || part.state === "approval-responded"
  );
  if (!holdsForUser) return stored;
  const seen = new Set<string>();
  const parts = (stored.parts as any[]).map((part) => {
    if (!isToolUIPart(part) || typeof part.toolCallId !== "string") return part;
    const heldPart = heldCalls.get(part.toolCallId);
    if (!heldPart) return part;
    seen.add(part.toolCallId);
    // A call that finished, or that the user already answered, keeps what the stored copy has.
    // An approval the route gave on the user's behalf (its id is the route's) is no answer.
    return (isResolvedToolState(part.state) &&
      (part as { preliminary?: boolean }).preliminary !== true) ||
      part.state === "output-denied" ||
      (part.state === "approval-responded" && !isRouteSynthesizedApprovalId(part.approval?.id))
      ? part
      : heldPart;
  });
  for (const [toolCallId, part] of heldCalls) {
    if (!seen.has(toolCallId)) parts.push(part);
  }
  // While the step is held, a call the stored copy has a decision for but no result (an approval, or
  // a denial) is asked again: no chunk can move the browser's call to a decided state, and the
  // browser submits only once every call is answered. It runs only after the new answer.
  const stillHeld = parts.some(
    (part) =>
      isToolUIPart(part) && heldCalls.has(part.toolCallId) && part.state === "approval-requested"
  );
  if (stillHeld) {
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (
        !isToolUIPart(part) ||
        (part.state !== "approval-responded" && part.state !== "output-denied")
      ) {
        continue;
      }
      const heldPart = heldCalls.get(part.toolCallId);
      if (heldPart?.state === "approval-requested") parts[i] = heldPart;
    }
  }
  return { ...stored, parts } as UIMessage;
}

/**
 * Where a held step stands against the stored copy of its reply (a hydrated chain may carry it):
 * whether a call of the step is still awaiting the user, the requests to send (those whose call is
 * awaiting that same approval id), and the calls the stored copy finished, which the browser holds
 * as pending and has to be told about. Only finished, non-preliminary results count as settled.
 * While the step is held, a stored decision with no result (an approval, or a denial) is asked
 * again. With nothing awaiting the user the step is not held, and the turn goes on as it does for
 * any reply a hydrated chain already carries.
 */
function heldReplyStatus(
  uiMessages: readonly UIMessage[],
  messageId: string | undefined,
  heldPartial: readonly ModelMessage[],
  asked: AskedApproval[]
): { waiting: boolean; asked: AskedApproval[]; settled: SettledCall[] } {
  const stored = messageId === undefined ? undefined : uiMessages.find((m) => m.id === messageId);
  if (!stored) return { waiting: true, asked, settled: [] };
  const toolParts = (stored.parts as any[]).filter(
    (part) => isToolUIPart(part) && typeof part.toolCallId === "string"
  );
  const heldCalls = new Set(readHandoverApprovals(heldPartial).requests.keys());
  const callsOfStep = toolParts.filter((part) => heldCalls.has(part.toolCallId));
  const waiting = callsOfStep.some((part) => part.state === "approval-requested");
  const stillAsked = asked.filter((ask) =>
    toolParts.some(
      (part) =>
        part.toolCallId === ask.toolCallId &&
        part.state === "approval-requested" &&
        part.approval?.id === ask.approvalId
    )
  );
  // Every call of the step, including the ones the route asked about itself: the browser holds each
  // as pending until it is told the stored copy finished it. Only a final output counts.
  const settled: SettledCall[] = [];
  for (const part of callsOfStep) {
    // `reconcileHeldHandover` already puts a preliminary output back to its held form; the check is
    // defensive.
    if (part.state === "output-available" && part.preliminary !== true) {
      settled.push({ toolCallId: part.toolCallId, output: part.output });
    } else if (part.state === "output-error") {
      settled.push({ toolCallId: part.toolCallId, errorText: part.errorText ?? "" });
    }
  }
  return { waiting, asked: stillAsked, settled };
}

/**
 * Splice a head-start handover partial into an accumulating message pair
 * (model + UI). Dedups by `messageId` against the UI chain (so a hydrated
 * history that already persisted the partial isn't doubled), then pushes the
 * partial into `modelMessages` and the synthesized UIMessage into `uiMessages`.
 * Shared by the `chat.agent` turn-0 splice and `ChatMessageAccumulator.applyHandover`.
 * @internal
 */
function spliceHandoverPartial(
  modelMessages: ModelMessage[],
  uiMessages: UIMessage[],
  signal: { partialAssistantMessage: ModelMessage[]; messageId?: string }
): { id: string; run: ModelMessage[] } | undefined {
  if (!signal.partialAssistantMessage || signal.partialAssistantMessage.length === 0) {
    return undefined;
  }
  // Skip if the hydrated chain already persisted the partial under this id. A step the user has
  // to answer for is reconciled into that message first: the user's answers merge onto a stored
  // call that is awaiting the approval they answer, and the stored copy may not have it yet. The
  // model lane is rebuilt from the UI lane when the answers arrive.
  const storedIndex =
    signal.messageId === undefined ? -1 : uiMessages.findIndex((m) => m.id === signal.messageId);
  if (storedIndex >= 0) {
    const stored = uiMessages[storedIndex]!;
    const held = synthesizeHandoverUIMessage(signal.partialAssistantMessage, signal.messageId);
    if (held) uiMessages[storedIndex] = reconcileHeldHandover(stored, held);
    return undefined;
  }
  const run = [...signal.partialAssistantMessage];
  modelMessages.push(...run);
  const partialUI = synthesizeHandoverUIMessage(signal.partialAssistantMessage, signal.messageId);
  if (!partialUI) return undefined;
  uiMessages.push(partialUI);
  return { id: partialUI.id, run };
}

/**
 * Per-turn background context queue. Messages added via `chat.backgroundWork.inject()`
 * are drained at the next `prepareStep` boundary and appended to the model messages.
 * @internal
 */
const chatBackgroundQueueKey = locals.create<ModelMessage[]>("chat.backgroundQueue");

/**
 * System-role context injected mid-conversation, held for the instructions lane.
 *
 * Kept apart from the message queue because ai@7 rejects a system message inside
 * `messages` for every provider — `standardizePrompt` throws upstream of any
 * provider call, and its own advice is to use the instructions option. Instructions
 * accept `Array<SystemModelMessage>`, so a system-role injection has a correct
 * home: appended as another system block rather than smuggled into the transcript.
 *
 * This is also the only way to inject *trusted* context. A message injected as
 * `user` is untrusted by construction, and a well-aligned model treats it that
 * way — it will say so, and re-derive the answer from tools instead.
 */
const chatInjectedInstructionsKey = locals.create<SystemModelMessage[]>(
  "chat.injectedInstructions"
);
/**
 * What a turn already consumed from the instructions lane, so a second
 * `toStreamTextOptions()` call in the same turn sees the same blocks.
 *
 * Consumed blocks are moved here rather than left in the pending lane: leaving
 * them there means an injection made during the consumed turn sits behind them,
 * and clearing the lane on the next turn destroys both.
 */
const chatInstructionsConsumedKey = locals.create<{
  turn: number;
  blocks: SystemModelMessage[];
}>("chat.injectedInstructionsConsumed");

/**
 * Run-scoped pipe counter. Stored in locals so concurrent runs in the
 * same worker don't share state.
 * @internal
 */
const chatPipeCountKey = locals.create<number>("chat.pipeCount");
/**
 * The current turn's channel observer tap, set before run() when the turn has channel observers
 * (ack stream edits, tool progress) and cleared at the turn boundary. `pipeChat` applies it so a
 * manual `chat.pipe()` inside run() feeds the same observers as the automatic pipe.
 * @internal
 */
const chatTurnChannelTapKey = locals.create<
  ((stream: ReadableStream<unknown>) => ReadableStream<unknown>) | undefined
>("chat.turnChannelTap");
const chatStopControllerKey = locals.create<AbortController>("chat.stopController");
const chatChannelSurfaceKey = locals.create<ChannelRunSurface | undefined>("chat.channelSurface");

/** Fetches a file URL through the run's channel connectors, cached for the run. */
type ChannelFileDownloader = (url: URL) => Promise<ChannelDownloadedFile | null>;

const chatChannelDownloadKey = locals.create<ChannelFileDownloader | undefined>(
  "chat.channelDownload"
);
/** Static (task-level) UIMessageStream options, set once during chatAgent setup. @internal */
const chatUIStreamStaticKey = locals.create<ChatUIMessageStreamOptions<UIMessage>>(
  "chat.uiMessageStreamOptions.static"
);
/** Per-turn UIMessageStream options, set via chat.setUIMessageStreamOptions(). @internal */
const chatUIStreamPerTurnKey = locals.create<ChatUIMessageStreamOptions<UIMessage>>(
  "chat.uiMessageStreamOptions.perTurn"
);

// ---------------------------------------------------------------------------
// Token usage helpers (internal)
// ---------------------------------------------------------------------------

/** Convenience re-export of the AI SDK's `LanguageModelUsage` type. */
export type ChatTurnUsage = LanguageModelUsage;

function emptyUsage(): LanguageModelUsage {
  return {
    inputTokens: undefined,
    outputTokens: undefined,
    totalTokens: undefined,
    inputTokenDetails: {
      noCacheTokens: undefined,
      cacheReadTokens: undefined,
      cacheWriteTokens: undefined,
    },
    outputTokenDetails: { textTokens: undefined, reasoningTokens: undefined },
  };
}

/**
 * The last step's usage of a `streamText` result: what the model's context window held on
 * its final call. It comes from `steps` because the result's `usage` is the last step's on
 * AI SDK 6 but the turn's sum on AI SDK 7. A custom stream source with no `steps` falls
 * back to its `usage`, which such a source supplies as the last step's. Raced against a 2s
 * timeout like the turn's `totalUsage`, since the promises can hang on a stop-abort.
 * Returns undefined when neither resolves in time.
 */
async function readLastStepUsage(result: unknown): Promise<LanguageModelUsage | undefined> {
  const stepsPromise = result != null ? (result as any).steps : undefined;
  const hasSteps = typeof stepsPromise?.then === "function";
  const source = hasSteps ? stepsPromise : result != null ? (result as any).usage : undefined;
  if (typeof source?.then !== "function") return undefined;
  try {
    const resolved = await Promise.race([
      source,
      new Promise<undefined>((r) => setTimeout(() => r(undefined), 2_000)),
    ]);
    return hasSteps
      ? (resolved as Array<{ usage?: LanguageModelUsage }> | undefined)?.at(-1)?.usage
      : (resolved as LanguageModelUsage | undefined);
  } catch {
    return undefined;
  }
}

function addUsage(a: LanguageModelUsage, b: LanguageModelUsage): LanguageModelUsage {
  const add = (x: number | undefined, y: number | undefined) =>
    x != null || y != null ? (x ?? 0) + (y ?? 0) : undefined;
  return {
    inputTokens: add(a.inputTokens, b.inputTokens),
    outputTokens: add(a.outputTokens, b.outputTokens),
    totalTokens: add(a.totalTokens, b.totalTokens),
    inputTokenDetails: {
      noCacheTokens: add(a.inputTokenDetails?.noCacheTokens, b.inputTokenDetails?.noCacheTokens),
      cacheReadTokens: add(
        a.inputTokenDetails?.cacheReadTokens,
        b.inputTokenDetails?.cacheReadTokens
      ),
      cacheWriteTokens: add(
        a.inputTokenDetails?.cacheWriteTokens,
        b.inputTokenDetails?.cacheWriteTokens
      ),
    },
    outputTokenDetails: {
      textTokens: add(a.outputTokenDetails?.textTokens, b.outputTokenDetails?.textTokens),
      reasoningTokens: add(
        a.outputTokenDetails?.reasoningTokens,
        b.outputTokenDetails?.reasoningTokens
      ),
    },
  };
}

// ---------------------------------------------------------------------------
// chat.setMessages — replace accumulated messages for compaction
// ---------------------------------------------------------------------------

/** @internal */
const chatOverrideMessagesKey = locals.create<UIMessage[]>("chat.overrideMessages");

/**
 * Tracks the current accumulated UI messages so chat.history.all() can
 * read them from outside the chatAgent closure.
 * @internal
 */
const chatCurrentUIMessagesKey = locals.create<UIMessage[]>("chat.currentUIMessages");

/**
 * Replace the accumulated conversation messages for the current run.
 *
 * Call from `onTurnStart` to compact before `run()` executes, or from
 * `onTurnComplete` to compact before the next turn. Takes `UIMessage[]`
 * and converts to `ModelMessage[]` internally.
 */
function setChatMessages<TUIM extends UIMessage = UIMessage>(uiMessages: TUIM[]): void {
  locals.set(chatOverrideMessagesKey, uiMessages);
}

// ---------------------------------------------------------------------------
// chat.history — imperative message history mutations
// ---------------------------------------------------------------------------

/**
 * Read the current message history state, accounting for pending overrides.
 * @internal
 */
function getChatHistoryState(): UIMessage[] {
  const pending = locals.get(chatOverrideMessagesKey);
  if (pending) return pending;
  return locals.get(chatCurrentUIMessagesKey) ?? [];
}

/**
 * A tool call surfaced by `chat.history.getPendingToolCalls()` /
 * `getResolvedToolCalls()`. Identifies the call by its `toolCallId` plus
 * the `messageId` of the assistant message that hosts it, so callers can
 * locate the part precisely without re-walking the chain.
 */
export type ChatToolCallRef = {
  toolCallId: string;
  toolName: string;
  messageId: string;
};

/**
 * A new tool result surfaced by `chat.history.extractNewToolResults()`.
 * `errorText` is set iff the part is in `output-error` state; otherwise
 * `output` carries the resolved value.
 */
export type ChatNewToolResult = {
  toolCallId: string;
  toolName: string;
  output: unknown;
  errorText?: string;
};

/**
 * Tool parts that are "done" — either succeeded with a value or failed
 * with an error. Excludes pending (`input-streaming`/`input-available`)
 * and approval (`approval-requested`/`approval-responded`) states.
 * @internal
 */
function isResolvedToolState(state: unknown): state is "output-available" | "output-error" {
  return state === "output-available" || state === "output-error";
}

/** @internal */
function isPendingToolState(state: unknown): state is "input-available" {
  return state === "input-available";
}

/**
 * Walk an assistant message and yield each tool part with its callId,
 * name, and state. Skips non-assistant messages and non-tool parts.
 * @internal
 */
function* iterateToolParts(
  message: UIMessage
): Generator<{ part: any; toolCallId: string; toolName: string; state: unknown }> {
  if (message.role !== "assistant") return;
  for (const part of (message.parts ?? []) as any[]) {
    if (!isToolUIPart(part)) continue;
    const toolCallId = part.toolCallId;
    if (typeof toolCallId !== "string" || toolCallId.length === 0) continue;
    yield {
      part,
      toolCallId,
      toolName: getToolName(part),
      state: part.state,
    };
  }
}

/**
 * Walk a partial assistant message and surface the tool calls the model
 * had started but never received a result for. Used at recovery boot to
 * populate `RecoveryBootEvent.pendingToolCalls`.
 *
 * The partial assistant in question is the orphan from a dead run — its
 * `turn-complete` never fired, so any `input-available` tool part is
 * truly orphan (NOT a stable HITL pause; HITL parts live on settled
 * messages, not on the partial).
 *
 * @internal
 */
function extractPendingToolCallsFromPartial(
  partial: UIMessage | undefined
): RecoveryPendingToolCall[] {
  if (!partial) return [];
  const out: RecoveryPendingToolCall[] = [];
  const parts = (partial.parts ?? []) as any[];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!isToolUIPart(part)) continue;
    if (!isPendingToolState(part.state)) continue;
    const toolCallId = part.toolCallId;
    if (typeof toolCallId !== "string" || toolCallId.length === 0) continue;
    out.push({
      toolCallId,
      toolName: getToolName(part),
      input: part.input,
      partIndex: i,
    });
  }
  return out;
}

/**
 * Tool parts on the *leaf* assistant message that are still waiting on
 * an answer (`input-available` state). Used to gate fresh user turns
 * during HITL flows.
 * @internal
 */
function getPendingToolCallsFromHistory(messages: UIMessage[]): ChatToolCallRef[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.role !== "assistant") continue;
    const pending: ChatToolCallRef[] = [];
    for (const { toolCallId, toolName, state } of iterateToolParts(msg)) {
      if (isPendingToolState(state)) {
        pending.push({ toolCallId, toolName, messageId: msg.id });
      }
    }
    return pending;
  }
  return [];
}

/**
 * All tool parts across the chain that have already produced an output
 * (`output-available` or `output-error`). Used to dedup re-saves when
 * the AI SDK resends an assistant with progressively more answered
 * parts.
 * @internal
 */
function getResolvedToolCallsFromHistory(messages: UIMessage[]): ChatToolCallRef[] {
  const out: ChatToolCallRef[] = [];
  for (const msg of messages) {
    for (const { toolCallId, toolName, state } of iterateToolParts(msg)) {
      if (isResolvedToolState(state)) {
        out.push({ toolCallId, toolName, messageId: msg.id });
      }
    }
  }
  return out;
}

/**
 * Pure helper: tool parts in `message` that have a fresh result not
 * already represented by the resolved toolCallIds in `messages`. The
 * `errorText` field is present only for `output-error` parts.
 *
 * Within a single `message`, duplicate `toolCallId`s emit only once
 * (first occurrence wins). This guards against malformed assistants
 * with repeated tool parts.
 * @internal
 */
function extractNewToolResultsFromHistory(
  message: UIMessage,
  messages: UIMessage[]
): ChatNewToolResult[] {
  const resolved = new Set(getResolvedToolCallsFromHistory(messages).map((r) => r.toolCallId));
  const seen = new Set<string>();
  const out: ChatNewToolResult[] = [];
  for (const { part, toolCallId, toolName, state } of iterateToolParts(message)) {
    if (!isResolvedToolState(state)) continue;
    if (resolved.has(toolCallId)) continue;
    if (seen.has(toolCallId)) continue;
    seen.add(toolCallId);
    if (state === "output-error") {
      out.push({ toolCallId, toolName, output: undefined, errorText: part.errorText });
    } else {
      out.push({ toolCallId, toolName, output: part.output });
    }
  }
  return out;
}

/**
 * Per-turn merge of an incoming wire `UIMessage` onto the matching entry
 * a `hydrateMessages` hook (or the default accumulator) provides. Used
 * to fold tool-state advances from the client into the agent's
 * authoritative chain without trusting the wire copy for fields the
 * LLM consumes.
 *
 * `hydrated` is treated as the source of truth for everything outside
 * tool-state advancement: text, reasoning blobs, provider metadata,
 * and tool `input` all stay as hydrated had them. We only overlay
 * tool parts whose incoming state is wire-advanced — `output-available`
 * / `output-error` (HITL `addToolOutput`) or `approval-responded` /
 * `output-denied` (approval flow) — and only the corresponding
 * resolution fields (`output` / `errorText` / `approval`). Hydrated
 * `input` and everything else stay put.
 *
 * Without this, a slim wire copy (which `TriggerChatTransport` /
 * `AgentChat.sendRaw` ship by default on HITL continuations) would
 * clobber the hydrated assistant — the next LLM call would receive a
 * tool call with no `input` and 4xx.
 *
 * @internal
 */
function mergeIncomingIntoHydrated<TMsg extends UIMessage>(
  hydrated: TMsg,
  incoming: UIMessage
): TMsg {
  const incomingAdvancedByCallId = new Map<string, any>();
  for (const part of (incoming.parts ?? []) as any[]) {
    if (!isToolUIPart(part)) continue;
    const toolCallId = part.toolCallId;
    if (typeof toolCallId !== "string" || toolCallId.length === 0) continue;
    if (!isWireAdvanceableToolState(part.state)) continue;
    incomingAdvancedByCallId.set(toolCallId, part);
  }

  if (incomingAdvancedByCallId.size === 0) return hydrated;

  let mutated = false;
  const hydratedParts = (hydrated.parts ?? []) as any[];
  const mergedParts = hydratedParts.map((part) => {
    if (!isToolUIPart(part)) return part;
    const toolCallId = part.toolCallId;
    if (typeof toolCallId !== "string" || toolCallId.length === 0) return part;
    const incomingPart = incomingAdvancedByCallId.get(toolCallId);
    if (!incomingPart) return part;
    // Terminal hydrated states (`output-available`, `output-error`,
    // `output-denied`) are authoritative — never regressed by a stale
    // wire arrival (replay, retry, out-of-order). `output-denied`
    // matters here because the wire's `approval-responded` could
    // otherwise overwrite a hydrated denial back to a non-terminal
    // state.
    if (isResolvedToolState(part.state) || part.state === "output-denied") {
      return part;
    }
    // Same state on both sides — no progression to apply.
    if (part.state === incomingPart.state) return part;
    mutated = true;
    if (incomingPart.state === "output-available") {
      return {
        ...part,
        state: incomingPart.state,
        output: incomingPart.output,
        ...(incomingPart.approval !== undefined ? { approval: incomingPart.approval } : {}),
      };
    }
    if (incomingPart.state === "output-error") {
      return {
        ...part,
        state: incomingPart.state,
        errorText: incomingPart.errorText,
        ...(incomingPart.approval !== undefined ? { approval: incomingPart.approval } : {}),
      };
    }
    // approval-responded / output-denied — overlay state + approval.
    return {
      ...part,
      state: incomingPart.state,
      ...(incomingPart.approval !== undefined ? { approval: incomingPart.approval } : {}),
    };
  });

  if (!mutated) return hydrated;
  return { ...hydrated, parts: mergedParts };
}

/**
 * Keep the incoming messages a client may add this turn: user messages, and tool resolutions that
 * answer a call in `history`, re-addressed to the stored message holding it. Anything else is dropped.
 *
 * @internal
 */
function resolveIncomingAgainstHistory<TMsg extends UIMessage>(
  incoming: readonly TMsg[],
  history: readonly UIMessage[]
): TMsg[] {
  const out: TMsg[] = [];
  for (const message of incoming) {
    const resolved =
      message.role === "user"
        ? message
        : message.role === "assistant"
          ? resolveClientToolResolution(message, history)
          : undefined;
    if (resolved) {
      out.push(resolved);
      continue;
    }
    logger.warn("chat.agent: dropped an incoming message that answers no pending tool call", {
      messageId: message.id,
      role: message.role,
    });
  }
  return out;
}

/**
 * Mirror of `slimSubmitMessageForWire`'s predicate. Kept here so the
 * agent runtime doesn't have to import from `ai-shared.ts` for a
 * one-liner. See that file for the full state-machine docs.
 *
 * @internal
 */
function isWireAdvanceableToolState(
  state: unknown
): state is "output-available" | "output-error" | "approval-responded" | "output-denied" {
  return (
    state === "output-available" ||
    state === "output-error" ||
    state === "approval-responded" ||
    state === "output-denied"
  );
}

/**
 * Imperative API for reading and modifying the accumulated message history.
 *
 * Mutations use the same deferred override mechanism as `chat.setMessages()`:
 * they are applied at lifecycle checkpoints (after hooks return). Reads are
 * synchronous against the current accumulator state.
 *
 * Can be called from `onTurnStart`, `onBeforeTurnComplete`, `onTurnComplete`,
 * `run()`, `onAction`, or AI SDK tools.
 */
const chatHistory = {
  /** Read the current accumulated UI messages (copy). */
  all(): UIMessage[] {
    return [...getChatHistoryState()];
  },

  /**
   * Read the current chain as an ordered `UIMessage[]`. Identical to
   * `all()`; use whichever name reads better in context.
   */
  getChain(): UIMessage[] {
    return chatHistory.all();
  },

  /**
   * Find a message by id. Returns `undefined` if no message with that id
   * is present in the current chain.
   */
  findMessage(messageId: string): UIMessage | undefined {
    return getChatHistoryState().find((m) => m.id === messageId);
  },

  /**
   * Tool calls on the *most recent* assistant message that are still in
   * `input-available` state (waiting on an `addToolOutput` answer). The
   * scan walks back from the tail and stops at the first assistant
   * message it finds, so a trailing user message does not change the
   * result — pending tool calls remain pending until they're resolved
   * on that assistant or the assistant is removed.
   *
   * Use this to gate fresh user turns or actions during HITL flows: if
   * `getPendingToolCalls().length > 0`, an `addToolOutput` is expected.
   *
   * Returns `[]` if there is no assistant message yet, or if the most
   * recent assistant has no pending tool calls.
   *
   * Approval flows (`approval-requested` / `approval-responded` states)
   * are not surfaced here. Those are about the user authorizing a tool
   * to run; "pending" is about the user *answering* a tool call.
   */
  getPendingToolCalls(): ChatToolCallRef[] {
    return getPendingToolCallsFromHistory(getChatHistoryState());
  },

  /**
   * Tool calls across the chain with a final result (`output-available`
   * or `output-error`). Use this to dedup re-saves when the AI SDK
   * resends an assistant message with progressively more answered parts.
   */
  getResolvedToolCalls(): ChatToolCallRef[] {
    return getResolvedToolCallsFromHistory(getChatHistoryState());
  },

  /**
   * Pure helper: returns the tool parts in `message` whose results are
   * not already represented in the current chain. Use this when
   * persisting tool results to your own store: each call surfaces only
   * the *new* answers, so writes stay idempotent across re-streams.
   * Duplicate `toolCallId`s within `message` itself are also collapsed
   * to a single entry.
   */
  extractNewToolResults(message: UIMessage): ChatNewToolResult[] {
    return extractNewToolResultsFromHistory(message, getChatHistoryState());
  },

  /** Replace all accumulated messages. Same as `chat.setMessages()`. */
  set(messages: UIMessage[]): void {
    locals.set(chatOverrideMessagesKey, messages);
  },

  /** Remove a specific message by ID. */
  remove(messageId: string): void {
    chatHistory.set(getChatHistoryState().filter((m) => m.id !== messageId));
  },

  /** Keep messages up to and including the given ID (undo/rollback). */
  rollbackTo(messageId: string): void {
    const current = getChatHistoryState();
    const idx = current.findIndex((m) => m.id === messageId);
    if (idx !== -1) {
      chatHistory.set(current.slice(0, idx + 1));
    }
  },

  /** Replace a specific message by ID (edit). */
  replace(messageId: string, message: UIMessage): void {
    chatHistory.set(getChatHistoryState().map((m) => (m.id === messageId ? message : m)));
  },

  /** Keep only messages in the given range. */
  slice(start: number, end?: number): void {
    chatHistory.set(getChatHistoryState().slice(start, end));
  },
};

/**
 * Model-only message override. Set by compaction to replace only the model
 * messages (what goes to the LLM) without affecting UI messages (what gets
 * persisted and displayed). This preserves full conversation history for the
 * user while keeping LLM context compact.
 * @internal
 */
const chatOverrideModelMessagesKey = locals.create<ModelMessage[]>("chat.overrideModelMessages");

// ---------------------------------------------------------------------------
// chat.compaction — prepareStep compaction API
// ---------------------------------------------------------------------------

/** State stored in locals during prepareStep compaction. */
interface CompactionState {
  summary: string;
  /**
   * How many of the generation's response messages the summary covers. Later
   * steps rebuild from the summary plus the response messages after these.
   * Returned by `chat.getCompactionState()` for custom `prepareStep` code.
   */
  baseResponseMessageCount: number;
  /** Completed steps summarized this turn; unlike message counts, matches UI step markers. */
  baseResponseStepCount: number;
}

/** @internal */
const chatCompactionStateKey = locals.create<CompactionState>("chat.compaction");
const chatOnCompactedKey =
  locals.create<(event: CompactedEvent) => Promise<void> | void>("chat.onCompacted");
/** @internal Full task `ctx` for the active `chat.agent` run (for hooks invoked from nested compaction). */
const chatAgentRunContextKey = locals.create<TaskRunContext>("chat.agentRunContext");
/** @internal When a mid-turn validation failure writes its terminal error. */
const chatCustomAgentClientDataErrorTimingKey = locals.create<"turn-end" | "arrival">(
  "chat.customAgent.clientDataErrorTiming"
);
/**
 * @internal Client-data errors held back until the open turn closes.
 *
 * The default timing exists so a bad send cannot truncate an answer already
 * being read, which means the write has to happen later rather than not at all:
 * the callback and the task log are server-side, so dropping the stream write
 * would leave the client with no signal that its frame was rejected.
 */
const chatCustomAgentDeferredClientDataErrorsKey = locals.create<ChatTaskWirePayload[]>(
  "chat.customAgent.deferredClientDataErrors"
);
/**
 * @internal Sequences the validating observer has claimed.
 *
 * The observer watches without consuming, so a record it is still validating is
 * also visible to a turn's read. Claiming makes ownership single: a read that
 * pulls a claimed record puts it back and keeps waiting, so exactly one of them
 * validates it and the schema runs once per frame.
 */
const chatObserverClaimedSeqNumsKey = locals.create<
  Map<number, { released: Promise<void>; release: () => void }>
>("chat.customAgent.observerClaims");
/** @internal Marks the root run created by `chat.customAgent()`. */
const chatCustomAgentRunKey = locals.create<boolean>("chat.customAgentRun");
/**
 * @internal Marks a run of an agent declared with `sandbox`. Its run token can't close its
 * session, so `chat.close()` fails before writing the close record.
 */
const chatSandboxedRunKey = locals.create<boolean>("chat.sandboxedRun");

/** A sandboxed agent's run token can't read environment signals, which mid-turn following needs. */
function assertSandboxAllowsVersionSkew(
  policy: ChatVersionSkewPolicy | undefined,
  sandboxed: boolean,
  where: string
): void {
  if (sandboxed && policy === "follow-mid-turn") {
    throw new Error(
      `${where} sets \`sandbox\` and \`versionSkew: "follow-mid-turn"\`. ` +
        'A sandboxed agent can\'t listen for environment signals; use "follow" or "hold".'
    );
  }
}

/** True when an agent's `sandbox` option is on. */
function sandboxEnabled({ sandbox }: Pick<TaskOptions<string>, "sandbox">): boolean {
  return sandbox !== undefined && sandbox !== false;
}
/** @internal Number of active `chat.createSession()` iterators in this run. */
const chatActiveSessionIteratorsKey = locals.create<number>("chat.createSession.activeIterators");
const chatPrepareMessagesKey =
  locals.create<(event: PrepareMessagesEvent<unknown>) => ModelMessage[] | Promise<ModelMessage[]>>(
    "chat.prepareMessages"
  );
/**
 * @internal The raw `tools` option from `chat.agent({ tools })`, either a
 * static `ToolSet` or a per-turn function. Set once at boot.
 */
const chatToolsOptionKey = locals.create<
  ToolSet | ((event: ResolveToolsEvent<unknown>) => ToolSet | Promise<ToolSet>)
>("chat.toolsOption");
/**
 * @internal The concrete `ToolSet` resolved for the current turn. Read by
 * `toModelMessages` so `convertToModelMessages` can re-run `toModelOutput` on
 * prior-turn tool results. Unset when no `tools` were declared (preserves the
 * exact pre-feature conversion behavior).
 */
const chatResolvedToolsKey = locals.create<ToolSet>("chat.resolvedTools");

/** @internal Flag set by `chat.requestUpgrade()` to exit the loop after the current turn. */
const chatUpgradeRequestedKey = locals.create<boolean>("chat.upgradeRequested");
/** @internal Target for the upgrade handoff, set by `chat.requestUpgrade({ externalDeploymentId })`. */
const chatUpgradeExternalDeploymentIdKey = locals.create<string>(
  "chat.upgradeExternalDeploymentId"
);

/**
 * @internal The running turn's mid-turn handover state.
 *
 * `followsMidTurn` is set when the agent has `versionSkew: "follow-mid-turn"`.
 * `requested` is set while the latest `trigger.skew-protection-threshold` signal puts this run's
 * version below the threshold for its task, and cleared when a later one doesn't.
 * `handOver` is set while the turn's response is piped by the managed pipe:
 * the managed `prepareStep` calls it between steps, and it resolves true once
 * every chunk of the finished steps is in the output and the pipe is detached.
 */
type TurnHandover = {
  followsMidTurn?: boolean;
  requested?: { version?: string };
  /** Steps of the reply finished by earlier runs, when this turn continues a handed-over one. */
  stepOffset?: number;
  handOver?: (finishedSteps: number, lastStepToolCallIds: string[]) => Promise<boolean>;
};
const chatTurnHandoverKey = locals.create<TurnHandover>("chat.turnHandover");

/** Whether this run's turn should move, from the latest `trigger.skew-protection-threshold` signal. */
function turnHandoverRequestFor(payload: unknown, ctx: TaskRunContext): TurnHandover["requested"] {
  const version = skewProtectionThresholdForTask(payload, ctx.task.id);
  if (!version) return undefined;
  const ownVersion = ctx.deployment?.version ?? ctx.run.version;
  if (!ownVersion || compareDeploymentVersions(ownVersion, version) >= 0) return undefined;
  return { version };
}

/** How long a handover waits for the finished steps' chunks to reach the output before giving up. */
const TURN_HANDOVER_DRAIN_TIMEOUT_MS = 5_000;

/**
 * At a step boundary: hand the running turn over if this run was asked to. True once the turn's
 * finished steps are written and its pipe is detached; the next step's model call must then
 * never start.
 */
async function handOverAtStepBoundary(steps: readonly CompactionStep[]): Promise<boolean> {
  const handover = locals.get(chatTurnHandoverKey);
  // `chat.requestUpgrade()` during the turn takes the same path as the signal.
  const asked = handover?.requested || locals.get(chatUpgradeRequestedKey);
  if (!asked || !handover?.handOver || steps.length === 0) return false;
  // A turn only goes on to another step after tool calls. Their ids tie this
  // boundary to the generation the turn is piping (see `whenToolStepFinished`).
  const lastStepToolCallIds =
    steps.at(-1)?.content.flatMap((part) => (part.toolCallId ? [part.toolCallId] : [])) ?? [];
  const finishedSteps = (handover.stepOffset ?? 0) + steps.length;
  const handedOver = await handover.handOver(finishedSteps, lastStepToolCallIds);
  if (handedOver) endStreamTextSpanAtHandover(finishedSteps, handover.requested?.version);
  return handedOver;
}

/**
 * The model call's `ai.streamText` span would never end once its turn is handed over: the next
 * step's `prepareStep` never settles. End it here, where it is the active span, saying why.
 */
function endStreamTextSpanAtHandover(afterSteps: number, thresholdVersion: string | undefined) {
  const span = trace.getActiveSpan();
  if (!span || (span as { name?: unknown }).name !== "ai.streamText") return;
  span.setAttributes({
    "chat.handover.afterSteps": afterSteps,
    ...(thresholdVersion ? { "chat.handover.thresholdVersion": thresholdVersion } : {}),
  });
  span.addEvent("turn handed over", { "chat.handover.afterSteps": afterSteps });
  span.end();
}

/**
 * Hand the running turn over to a newer version at this step boundary, if it was asked to.
 * Only for agents with `versionSkew: "follow-mid-turn"`; otherwise it does nothing.
 *
 * `chat.toStreamTextOptions()` and `turn.prepareStep()` do this already. Call it first in your
 * own `prepareStep` when you pass neither. When the turn is handed over the returned promise
 * never settles, so the next step never starts and the run exits.
 *
 * @example
 * ```ts
 * streamText({
 *   model,
 *   messages,
 *   prepareStep: async (step) => {
 *     await chat.handOverAtStep(step);
 *     return myPrepareStep(step);
 *   },
 * });
 * ```
 */
async function handOverAtStep(step: { steps: readonly unknown[] }): Promise<void> {
  if (!locals.get(chatTurnHandoverKey)?.followsMidTurn) return;
  if (await handOverAtStepBoundary(step.steps as readonly CompactionStep[])) {
    await new Promise<never>(() => {});
  }
}

/**
 * The turn a previous run handed over, read at a `chat.createSession` continuation boot: the reply
 * so far (the `.out` tail ends on a `turn-handover` marker), the message it answers (the head of
 * the unconsumed `.in` tail), and whether a stop was sent during the handover.
 */
async function readHandedOverTurn(chatId: string): Promise<
  | {
      partial: UIMessage;
      answered?: { message: UIMessage; seqNum: number };
      /** The id of the message the reply answers, also when it isn't on `.in` (a payload). */
      answeredId?: string;
      /** Messages the previous run injected into the reply: part of it, never answered again. */
      injected: { message: UIMessage; seqNum: number }[];
      stopped: boolean;
      /** The highest `.in` seq read, for the router's replay window. */
      lastSeqNum?: number;
      /** Steps of the reply finished before it was handed over. */
      steps: number;
    }
  | undefined
> {
  try {
    return await retryWhileApiUnavailable("chat session: reading a handed-over turn", () =>
      readHandedOverTurnOnce(chatId)
    );
  } catch (error) {
    // Booting without the turn would answer its message again from the first step: fail instead.
    if (isApiUnavailable(error)) throw error;
    logger.warn("chat session: reading a handed-over turn failed; continuing without it", {
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

async function readHandedOverTurnOnce(chatId: string) {
  const out = await replaySessionOutTail<UIMessage>(chatId);
  if (!out.handover || !out.partial) return undefined;
  // Without the cursor the tail is read from the start, as chat.agent's boot does.
  const cursor = await findLatestSessionInCursor(chatId).catch((error: unknown) => {
    if (isApiUnavailable(error)) throw error;
    return undefined;
  });
  const tail = await replaySessionInTailWithChannels<UIMessage>(chatId, {
    lastEventId: cursor !== undefined ? String(cursor) : undefined,
  });
  // Without the marker's id (an older SDK wrote it), the head of the tail is the answered one.
  const answeredId = out.handover.answeredId;
  const answered = answeredId
    ? tail.messages.find((entry) => entry.message.id === answeredId)
    : tail.messages[0];
  const injectedIds = new Set(steeringMarkers([out.partial]).flatMap((m) => m.messageIds));
  return {
    partial: out.partial,
    steps: out.handover.steps,
    ...(answered ? { answered: { message: answered.message, seqNum: answered.seqNum } } : {}),
    injected: tail.messages
      .filter((entry) => entry !== answered && injectedIds.has(entry.message.id))
      .map((entry) => ({ message: entry.message, seqNum: entry.seqNum })),
    ...((answeredId ?? answered?.message.id)
      ? { answeredId: answeredId ?? answered?.message.id }
      : {}),
    stopped: stoppedDuringHandover(tail.stops, answered?.seqNum),
    ...(tail.lastSeqNum !== undefined ? { lastSeqNum: tail.lastSeqNum } : {}),
  };
}

/**
 * The user messages right before a handed-over partial at the end of `chain`: the one the reply
 * answers and any the previous run injected into it.
 */
function usersBeforeHandedOverPartial<T extends UIMessage>(chain: readonly T[]): T[] {
  let start = chain.length - 1;
  while (start > 0 && chain[start - 1]!.role === "user") start--;
  return chain.slice(start, chain.length - 1);
}

/**
 * Whether a stop was sent while the previous run handed its turn over. That run acts on a stop
 * only while its turn runs, so one after the answered message reached nobody.
 */
function stoppedDuringHandover(stopSeqs: readonly number[], answeredSeq: number | undefined) {
  return stopSeqs.some((seqNum) => seqNum > (answeredSeq ?? Number.NEGATIVE_INFINITY));
}

type ArmedTurnHandover = {
  /** The signal to pipe the response with: aborted once the turn is handed over. */
  signal: AbortSignal;
  /** How many steps finished before the turn was handed over; undefined until it is. */
  afterSteps(): number | undefined;
};

/**
 * From here the running turn can be handed over at a step boundary: `turnHandover.handOver`
 * waits until the output holds every chunk of the finished steps, then aborts the returned signal
 * to detach the pipe. Clear `turnHandover.handOver` when the pipe ends.
 */
function armTurnHandover(turnHandover: TurnHandover, turnSignal: AbortSignal): ArmedTurnHandover {
  const controller = new AbortController();
  const response = managedResponse();
  let afterSteps: number | undefined;
  turnHandover.handOver = async (finishedSteps, lastStepToolCallIds) => {
    if (turnSignal.aborted) return false;
    const written = await response.whenToolStepFinished(
      lastStepToolCallIds,
      TURN_HANDOVER_DRAIN_TIMEOUT_MS
    );
    if (!written || turnSignal.aborted) return false;
    afterSteps = finishedSteps;
    controller.abort(new DOMException("turn handed over", "AbortError"));
    return true;
  };
  return { signal: AbortSignal.any([turnSignal, controller.signal]), afterSteps: () => afterSteps };
}

/**
 * The turn was handed over: flush what the finished steps wrote, write the handover marker, and
 * start the run that continues the reply. The marker goes first so that run finds it at boot.
 * Returns the continuing run's id when it started.
 */
async function finishHandedOverTurn(
  chatId: string,
  handover: SessionRunHandover,
  answeredId: string | undefined
): Promise<string | undefined> {
  // One decision for the marker and every request: `chat.defer()` work can still change it.
  const upgrade = locals.get(chatUpgradeRequestedKey)
    ? { externalDeploymentId: locals.get(chatUpgradeExternalDeploymentIdKey) }
    : undefined;
  await locals.get(chatManagedResponseKey)?.close();
  await getChatSession().out.writeControl(TRIGGER_CONTROL_SUBTYPE.TURN_HANDOVER, [
    [TURN_HANDOVER_STEPS_HEADER, String(handover.afterSteps)],
    ...(answeredId ? [[TURN_HANDOVER_ANSWERED_HEADER, answeredId] as [string, string]] : []),
    ...(upgrade
      ? [[TURN_HANDOVER_UPGRADE_HEADER, upgrade.externalDeploymentId ?? ""] as [string, string]]
      : []),
  ]);
  return continueHandedOverTurn(chatId, handover, upgrade);
}

/** Wait for the turn's `chat.defer()` work, at most 5 seconds. */
async function awaitDeferredWork(): Promise<void> {
  const deferred = locals.get(chatDeferKey);
  if (deferred && deferred.size > 0) {
    await Promise.race([
      Promise.allSettled(deferred),
      new Promise<void>((r) => setTimeout(r, 5_000)),
    ]);
  }
}

/**
 * Start the run that continues a handed-over turn: the upgrade target when `chat.requestUpgrade()`
 * asked for the handover, otherwise the current deployment as a skew protection move.
 */
async function continueHandedOverTurn(
  chatId: string,
  handover: SessionRunHandover,
  upgrade: { externalDeploymentId?: string } | undefined
): Promise<string | undefined> {
  const thresholdVersion = locals.get(chatTurnHandoverKey)?.requested?.version;
  try {
    return await retryWhileApiUnavailable("chat: starting the run a turn was handed to", () =>
      performEndAndContinue(
        upgrade
          ? {
              reason: "upgrade",
              externalDeploymentId: upgrade.externalDeploymentId,
              handover,
            }
          : {
              reason: "skew-threshold",
              handover: { ...handover, ...(thresholdVersion ? { thresholdVersion } : {}) },
            }
      )
    );
  } catch (error) {
    // The run exits with the marker last. The server sees the run end on it and starts the run
    // that continues the reply.
    logger.warn("chat: starting the run a turn was handed to failed", { chatId, error });
    return undefined;
  }
}

/**
 * The waits between tries of a call a mid-turn handover depends on, about three minutes in all, so
 * a turn isn't dropped while the API restarts. Each try is a request the API client already retries
 * for a few seconds.
 */
const API_UNAVAILABLE_RETRY_DELAYS_MS = [1, 2, 4, 8, 15, 30, 30, 30, 30, 30].map((s) => s * 1000);
let apiUnavailableRetryDelaysMs: readonly number[] = API_UNAVAILABLE_RETRY_DELAYS_MS;

/** @internal */
export function __setApiUnavailableRetryDelaysForTests(delays: readonly number[] | undefined) {
  apiUnavailableRetryDelaysMs = delays ?? API_UNAVAILABLE_RETRY_DELAYS_MS;
}

/**
 * Whether the API didn't answer: no response, or a 5xx, 408 or 429. A 4xx is the server's answer
 * and isn't retried, nor is an error that didn't come from the API.
 */
function isApiUnavailable(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  return (
    error.status === undefined ||
    error.status >= 500 ||
    error.status === 408 ||
    error.status === 429
  );
}

/** Run `fn`, trying again while the API is unavailable; the last error is thrown. */
async function retryWhileApiUnavailable<T>(what: string, fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const delayMs = apiUnavailableRetryDelaysMs[attempt];
      if (delayMs === undefined || !isApiUnavailable(error)) throw error;
      logger.warn(`${what} failed; trying again`, {
        attempt: attempt + 1,
        delayMs,
        error: error instanceof Error ? error.message : String(error),
      });
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

/**
 * The running turn's handover state (also set in locals for the step-boundary check) and the
 * function that stops listening. With `versionSkew: "follow-mid-turn"` the run listens for
 * `trigger.skew-protection-threshold` while the turn runs; otherwise it opens no connection and
 * only `chat.requestUpgrade()` can hand the turn over.
 */
function listenForTurnHandover(policy: ChatVersionSkewPolicy | undefined): {
  turnHandover: TurnHandover;
  stop: () => void;
} {
  const followsMidTurn = policy === "follow-mid-turn";
  const turnHandover: TurnHandover = { followsMidTurn };
  locals.set(chatTurnHandoverKey, turnHandover);
  const ctx = taskContext.ctx;
  const stop =
    ctx && followsMidTurn
      ? signals.on(SKEW_PROTECTION_THRESHOLD_SIGNAL, (signal) => {
          turnHandover.requested = turnHandoverRequestFor(signal.payload, ctx);
        })
      : () => {};
  return { turnHandover, stop };
}

/**
 * @internal Flag set by `chat.endRun()` to exit the loop after the current
 * turn completes, without any upgrade semantics. Checked at the same
 * post-turn / pre-wait sites as `chatUpgradeRequestedKey`.
 */
const chatEndRunRequestedKey = locals.create<boolean>("chat.endRunRequested");

/**
 * @internal Set by `chat.close()`. Holds the close request (and its reason)
 * for the rest of the run: the loop writes the terminal `session-closed`
 * record, closes the session row, and exits at the same post-turn /
 * pre-wait sites as `chatEndRunRequestedKey`.
 */
const chatCloseRequestedKey = locals.create<{ reason?: string }>("chat.closeRequested");

/** @internal Matches the server's `CloseSessionRequestBody.reason` cap. */
const CHAT_CLOSE_REASON_MAX_LENGTH = 256;

/** @internal Set once the session row is closed, so the close happens once. */
const chatClosePerformedKey = locals.create<boolean>("chat.closePerformed");

/**
 * @internal Set once the terminal `.out` record is written. Tracked apart from
 * {@link chatClosePerformedKey} so a retried close does not emit a second
 * client-visible event.
 */
const chatCloseRecordWrittenKey = locals.create<boolean>("chat.closeRecordWritten");

/**
 * Event passed to `summarize` callbacks.
 */
export type SummarizeEvent = {
  /** The current model messages to summarize. */
  messages: ModelMessage[];
  /** Full usage object from the triggering step/turn. */
  usage?: LanguageModelUsage;
  /** Cumulative token usage across all completed turns. Present in chat.agent contexts. */
  totalUsage?: LanguageModelUsage;
  /** The chat session ID (if running inside a chat.agent). */
  chatId?: string;
  /** The current turn number (0-indexed, if inside a chat.agent). */
  turn?: number;
  /** Custom data from the frontend (if inside a chat.agent). */
  clientData?: unknown;
  /**
   * Where compaction is running:
   * - `"inner"` — between tool-call steps (prepareStep)
   * - `"outer"` — between turns
   */
  source?: "inner" | "outer";
  /** The step number (0-indexed). Only present when `source` is `"inner"`. */
  stepNumber?: number;
};

/**
 * Event passed to `compactUIMessages` and `compactModelMessages` callbacks.
 */
export type CompactMessagesEvent<TUIM extends UIMessage = UIMessage> = {
  /** The generated summary text. */
  summary: string;
  /** The current UI messages (full conversation). */
  uiMessages: TUIM[];
  /** The current model messages (full conversation). */
  modelMessages: ModelMessage[];
  /** The chat session ID. */
  chatId: string;
  /** The current turn number (0-indexed). */
  turn: number;
  /** Custom data from the frontend. */
  clientData?: unknown;
  /**
   * Where compaction is running:
   * - `"inner"` — between tool-call steps (prepareStep)
   * - `"outer"` — between turns
   */
  source: "inner" | "outer";
};

/**
 * Options for the `compaction` field on `chat.agent()`.
 *
 * Handles compaction automatically in both the inner loop (prepareStep, between
 * tool-call steps) and the outer loop (between turns, for single-step responses
 * where prepareStep never fires).
 */
export type ChatAgentCompactionOptions<TUIM extends UIMessage = UIMessage> = {
  /** Decide whether to compact. Return true to trigger compaction. */
  shouldCompact: (event: ShouldCompactEvent) => boolean | Promise<boolean>;
  /** Generate a summary from the current messages. Return the summary text. */
  summarize: (event: SummarizeEvent) => Promise<string>;
  /**
   * Transform UI messages after compaction (what gets persisted and displayed).
   * Default: preserve all UI messages unchanged.
   *
   * @example
   * ```ts
   * // Flatten to summary
   * compactUIMessages: ({ summary }) => [{
   *   id: generateId(), role: "assistant",
   *   parts: [{ type: "text", text: `[Summary]\n\n${summary}` }],
   * }],
   *
   * // Summary + keep last 4 messages
   * compactUIMessages: ({ uiMessages, summary }) => [
   *   { id: generateId(), role: "assistant",
   *     parts: [{ type: "text", text: `[Summary]\n\n${summary}` }] },
   *   ...uiMessages.slice(-4),
   * ],
   * ```
   */
  compactUIMessages?: (event: CompactMessagesEvent<TUIM>) => TUIM[] | Promise<TUIM[]>;
  /**
   * Transform model messages after compaction (what gets sent to the LLM).
   * Default: replace all with a single summary message.
   *
   * @example
   * ```ts
   * // Summary + keep last 2 model messages
   * compactModelMessages: ({ modelMessages, summary }) => [
   *   { role: "user", content: summary },
   *   ...modelMessages.slice(-2),
   * ],
   * ```
   */
  compactModelMessages?: (
    event: CompactMessagesEvent<TUIM>
  ) => ModelMessage[] | Promise<ModelMessage[]>;
};

/** @internal */
const chatAgentCompactionKey =
  locals.create<ChatAgentCompactionOptions<UIMessage>>("chat.agentCompaction");

// ---------------------------------------------------------------------------
// Pending messages — mid-execution message injection via prepareStep
// ---------------------------------------------------------------------------

/**
 * Event passed to `shouldInject` and `prepareMessages` callbacks.
 */
export type PendingMessagesBatchEvent<TUIM extends UIMessage = UIMessage> = {
  /** All pending UI messages that arrived during streaming (batch). */
  messages: TUIM[];
  /** Current model messages in the conversation. */
  modelMessages: ModelMessage[];
  /** Completed steps so far. */
  steps: CompactionStep[];
  /** Current step number (0-indexed). */
  stepNumber: number;
  /** Chat session ID. */
  chatId: string;
  /** Current turn number (0-indexed). */
  turn: number;
  /** Custom data from the frontend. */
  clientData?: unknown;
};

/**
 * Event passed to `onReceived` callback (per-message, as they arrive).
 */
export type PendingMessageReceivedEvent<TUIM extends UIMessage = UIMessage> = {
  /** The UI message that arrived during streaming. */
  message: TUIM;
  /** Chat session ID. */
  chatId: string;
  /** Current turn number (0-indexed). */
  turn: number;
  /** Custom data from the frontend. */
  clientData?: unknown;
};

/**
 * Event passed to `onInjected` callback (batch, after injection).
 */
export type PendingMessagesInjectedEvent<TUIM extends UIMessage = UIMessage> = {
  /** All UI messages that were injected. */
  messages: TUIM[];
  /** The model messages that were injected. */
  injectedModelMessages: ModelMessage[];
  /** Chat session ID. */
  chatId: string;
  /** Current turn number (0-indexed). */
  turn: number;
  /** Custom data from the frontend. */
  clientData?: unknown;
  /** Step number where injection occurred. */
  stepNumber: number;
};

/**
 * Options for the `pendingMessages` field on `chat.agent()`, `chat.createSession()`,
 * or `ChatMessageAccumulator`.
 *
 * Configures how messages that arrive during streaming are handled. When
 * `shouldInject` is provided and returns `true`, the full batch of pending
 * messages is injected between tool-call steps via `prepareStep`.
 * Otherwise, messages queue for the next turn.
 */
export type PendingMessagesOptions<TUIM extends UIMessage = UIMessage> = {
  /**
   * Decide whether to inject pending messages between tool-call steps.
   * Called once per step boundary with the full batch of pending messages.
   * If absent, no injection happens — messages only queue for the next turn.
   */
  shouldInject?: (event: PendingMessagesBatchEvent<TUIM>) => boolean | Promise<boolean>;
  /**
   * Transform the batch of pending messages before injection.
   * Return the model messages to inject.
   * Default: convert each UI message via `convertToModelMessages`.
   */
  prepare?: (event: PendingMessagesBatchEvent<TUIM>) => ModelMessage[] | Promise<ModelMessage[]>;
  /** Called when a message arrives during streaming (per-message). */
  onReceived?: (event: PendingMessageReceivedEvent<TUIM>) => void | Promise<void>;
  /** Called after a batch of messages is injected via `prepareStep`. */
  onInjected?: (event: PendingMessagesInjectedEvent<TUIM>) => void | Promise<void>;
};

/**
 * The data part type used to signal that pending messages were injected
 * between tool-call steps. The frontend can match on this to render
 * injection points inline in the assistant response.
 */
// `PENDING_MESSAGE_INJECTED_TYPE` lives in `./ai-shared.ts` so the chat
// React hooks (`@trigger.dev/sdk/chat/react`) can import it without
// dragging `ai.ts` into the browser graph. Re-exported here so
// `@trigger.dev/sdk/ai` consumers still see it.
export { PENDING_MESSAGE_INJECTED_TYPE, upsertIncomingMessage };
export type { InferChatClientData, InferChatUIMessage, InferChatUIMessageFromTools };

/** @internal */
/**
 * A message observed mid-turn and offered for injection. `seqNum` is the record
 * it came from, so injecting can take it off the router; a batch that is
 * declined leaves its records queued and they become later turns instead.
 * Absent for entries that did not come from a channel record.
 */
type SteeringQueueEntry = {
  uiMessage: UIMessage;
  modelMessages: ModelMessage[];
  seqNum?: number;
  /**
   * Takes the message for injection when it isn't a router record: a message the
   * boot recovered from the `.in` tail and queued as a later turn. False when that
   * turn already started. `release` gives it back if the transform fails.
   */
  claim?: () => boolean;
  release?: () => void;
};
/** @internal */
const chatPendingMessagesKey = locals.create<PendingMessagesOptions>("chat.pendingMessages");
/** @internal */
const chatSteeringQueueKey = locals.create<SteeringQueueEntry[]>("chat.steeringQueue");

/**
 * This turn's new messages, as `onTurnComplete.newUIMessages` will see them.
 *
 * Held in locals because `drainSteeringQueue` runs outside the turn closure and
 * has to append the messages it injects. Without that, an injected message
 * reaches the model and the browser but no hook, so an app persisting from
 * `onTurnComplete` never learns it existed.
 */
const chatTurnNewUIMessagesKey = locals.create<UIMessage[]>("chat.turnNewUIMessages");

/**
 * Steering messages a drain consumed that the model accumulator has not been
 * given yet.
 *
 * The two accumulators are maintained separately, and the model one is
 * normally advanced by appending each turn's delta. A drained message is
 * appended to the UI one but reaches the model only through the `prepareStep`
 * return value, which is per-step: without this the model lane never learns
 * the message exists and every later turn of the run answers without it,
 * while the browser, the snapshot and `chat.history.*` all still show it.
 *
 * Held as the messages rather than a "rebuild me" flag because the model lane
 * can only be appended to, never reconstructed. Compaction replaces it with a
 * summary and deliberately leaves the UI lane whole, so reconverting the UI
 * lane restores every message the summary replaced.
 */
const chatPendingSteerKey = locals.create<PendingSteer[]>("chat.pendingSteer");

/**
 * A consumed steering message in both forms: the UI message for display and
 * persistence, and the model messages `pendingMessages.prepare` produced for
 * it, which is what the model actually saw and what later turns must see too.
 */
type PendingSteer = { ui: UIMessage; model: ModelMessage[] };
/** @internal — IDs of messages that were successfully injected via prepareStep */
const chatInjectedMessageIdsKey = locals.create<Set<string>>("chat.injectedMessageIds");
const chatManagedResponseKey = locals.create<ManagedChatResponse>("chat.managedResponse");
const chatManagedResponseActiveKey = locals.create<boolean>("chat.managedResponseActive");
const chatSteeringInjectionsKey =
  locals.create<Map<string, SteeringInjection>>("chat.steeringInjections");

function managedResponse(): ManagedChatResponse {
  let response = locals.get(chatManagedResponseKey);
  if (!response || response.isClosed) {
    response = new ManagedChatResponse(async (stream) => {
      const { waitUntilComplete } = chatStream.pipe(stream, { spanName: "managed chat response" });
      await waitUntilComplete();
    });
    locals.set(chatManagedResponseKey, response);
  }
  return response;
}

/**
 * Event passed to the `prepareMessages` hook.
 */
export type PrepareMessagesEvent<TClientData = unknown> = {
  /** The messages to transform. Return the transformed array. */
  messages: ModelMessage[];
  /** Why messages are being prepared. */
  reason:
    | "run" // Messages being passed to run() for streamText
    | "compaction-rebuild" // Rebuilding from a previous compaction summary
    | "compaction-result"; // Fresh compaction just produced these messages
  /** The chat session ID. */
  chatId: string;
  /** The current turn number (0-indexed). */
  turn: number;
  /** Custom data from the frontend. */
  clientData?: TClientData;
};

/**
 * Event passed to the per-turn `tools` function form on `chat.agent`.
 *
 * Use this when the active tool set depends on per-turn context (the user, a
 * feature flag, etc.). Return the `ToolSet` to use for converting this turn's
 * history. Only `inputSchema` and `toModelOutput` are read during conversion,
 * so a lightweight map (no `execute`) is fine.
 */
export type ResolveToolsEvent<TClientData = unknown> = {
  /** The chat session ID. */
  chatId: string;
  /** The current turn number (0-indexed). */
  turn: number;
  /** Whether this run is continuing an existing chat. */
  continuation: boolean;
  /** Custom data from the frontend. */
  clientData?: TClientData;
};

/**
 * Data shape for `data-compaction` stream chunks emitted during compaction.
 * Use to type the `data` field when rendering compaction parts in the frontend.
 */
export type CompactionChunkData = {
  status: "compacting" | "complete";
  totalTokens: number | undefined;
};

/**
 * Event passed to the `onCompacted` callback.
 */
export type CompactedEvent = {
  /** Task run context — same as `task` lifecycle hooks and `chat.agent` `run({ ctx })`. */
  ctx: TaskRunContext;
  /** The generated summary text. */
  summary: string;
  /** The messages that were compacted (pre-compaction). */
  messages: ModelMessage[];
  /** Number of messages before compaction. */
  messageCount: number;
  /** Token usage from the step that triggered compaction. */
  usage: LanguageModelUsage;
  /** Total token count that triggered compaction. */
  totalTokens: number | undefined;
  /** Input token count from the triggering step. */
  inputTokens: number | undefined;
  /** Output token count from the triggering step. */
  outputTokens: number | undefined;
  /** The step number where compaction occurred (0-indexed). */
  stepNumber: number;
  /** The chat session ID (if running inside a chat.agent). */
  chatId?: string;
  /** The current turn number (if running inside a chat.agent). */
  turn?: number;
  /** Custom data from the frontend (if inside a chat.agent). */
  clientData?: unknown;
  /** Stream writer — write custom `UIMessageChunk` parts to the chat stream. Lazy: no overhead if unused. */
  writer: ChatWriter;
};

/**
 * Event passed to `shouldCompact` callbacks.
 */
export type ShouldCompactEvent = {
  /** The current model messages (full conversation). */
  messages: ModelMessage[];
  /**
   * Total token count of the triggering model call: the step that just finished
   * (`"inner"`), or the turn's LAST step (`"outer"`). This is the size of the
   * context the model held on that call, which is what a compaction decision is
   * about. It is never the sum over a multi-step turn; see `turnUsage` for that.
   */
  totalTokens: number | undefined;
  /** Input token count of the triggering model call (see `totalTokens`). */
  inputTokens: number | undefined;
  /** Output token count of the triggering model call (see `totalTokens`). */
  outputTokens: number | undefined;
  /** Full usage object of the triggering model call (see `totalTokens`). */
  usage?: LanguageModelUsage;
  /**
   * The whole turn's usage summed over every step, as the provider billed it.
   * Only present when `source` is `"outer"`.
   */
  turnUsage?: LanguageModelUsage;
  /** Cumulative token usage across all completed turns. Present in chat.agent contexts. */
  totalUsage?: LanguageModelUsage;
  /** The chat session ID (if running inside a chat.agent). */
  chatId?: string;
  /** The current turn number (0-indexed, if inside a chat.agent). */
  turn?: number;
  /** Custom data from the frontend (if inside a chat.agent). */
  clientData?: unknown;
  /**
   * Where this check is running:
   * - `"inner"` — between tool-call steps (prepareStep)
   * - `"outer"` — between turns (after response, before onBeforeTurnComplete)
   */
  source?: "inner" | "outer";
  /** The step number (0-indexed). Only present when `source` is `"inner"`. */
  stepNumber?: number;
  /** The steps array from prepareStep. Only present when `source` is `"inner"`. */
  steps?: CompactionStep[];
};

/**
 * Options for `chat.compaction()` — the high-level prepareStep factory.
 */
export type CompactionOptions = {
  /** Generate a summary from the current messages. Return the summary text. */
  summarize: (messages: ModelMessage[]) => Promise<string>;
  /** Token threshold — compact when totalTokens exceeds this. Ignored if `shouldCompact` is provided. */
  threshold?: number;
  /** Custom compaction trigger. When provided, used instead of `threshold`. */
  shouldCompact?: (event: ShouldCompactEvent) => boolean | Promise<boolean>;
};

/** A step object as received in prepareStep's `steps` array. */
export type CompactionStep = {
  usage: LanguageModelUsage;
  finishReason: string;
  content: Array<{ type: string; toolCallId?: string }>;
  response: { messages: Array<any> };
};

/**
 * Result of `chat.compact()`. Discriminated union so you can inspect
 * what happened, but also directly compatible with prepareStep's return type.
 *
 * - `"skipped"` — no compaction needed (first step, boundary unsafe, or under threshold). Return `undefined` to prepareStep.
 * - `"rebuilt"` — previous compaction exists, messages rebuilt from summary + new response messages.
 * - `"compacted"` — compaction just happened, includes the generated summary.
 */
export type CompactResult =
  | { type: "skipped" }
  | { type: "rebuilt"; messages: ModelMessage[] }
  | { type: "compacted"; messages: ModelMessage[]; summary: string };

/**
 * Options for `chat.compact()` — the low-level compaction function.
 */
export type CompactOptions = {
  /** Generate a summary from the current messages. Return the summary text. */
  summarize: (messages: ModelMessage[]) => Promise<string>;
  /** Token threshold — compact when totalTokens exceeds this. Ignored if `shouldCompact` is provided. */
  threshold?: number;
  /** Custom compaction trigger. When provided, used instead of `threshold`. */
  shouldCompact?: (event: ShouldCompactEvent) => boolean | Promise<boolean>;
  /**
   * The `responseMessages` your `prepareStep` receives. AI SDK 7 passes them,
   * and without them later steps cannot be rebuilt after a compaction on AI
   * SDK 7. Earlier AI SDK versions do not need them.
   */
  responseMessages?: ModelMessage[];
};

/**
 * The `summarize` that `chatCompact` calls between tool steps for a compaction configured on
 * `chat.agent`, a session turn or a `MessageAccumulator`: the event is built here once, so no
 * surface hands the callback less than the others do.
 * @internal
 */
function innerSummarize(
  compaction: ChatAgentCompactionOptions,
  steps: CompactionStep[]
): (messages: ModelMessage[]) => Promise<string> {
  return (messages) =>
    compaction.summarize({
      messages,
      usage: steps.at(-1)?.usage,
      source: "inner",
      stepNumber: steps.length - 1,
      ...chatEventContext(),
    });
}

/**
 * Check that no tool calls are in-flight in a step's content.
 * Used before compaction to avoid losing tool state mid-execution.
 * @internal
 */
function isStepBoundarySafe(step: {
  finishReason: string;
  content: Array<{ type: string; toolCallId?: string }>;
}): boolean {
  if (step.finishReason === "error") return false;
  const callIds = new Set(
    step.content.filter((p) => p.type === "tool-call").map((p) => p.toolCallId)
  );
  const settledIds = new Set(
    step.content
      .filter((p) => p.type === "tool-result" || p.type === "tool-error")
      .map((p) => p.toolCallId)
  );
  return ![...callIds].some((id) => !settledIds.has(id));
}

/**
 * True when a model message is a `tool` message carrying a
 * `tool-approval-response` part — the trailing row a head-start handover
 * reshapes a pending first-turn tool call into. AI SDK's `collectToolApprovals`
 * only inspects the conversation's last message, so this row must survive to
 * `streamText` intact for the agent to execute the handed-over call.
 * @internal
 */
function hasToolApprovalResponse(message: ModelMessage | undefined): message is ModelMessage {
  return (
    message?.role === "tool" &&
    Array.isArray(message.content) &&
    message.content.some(
      (part) =>
        part != null &&
        typeof part === "object" &&
        (part as { type?: string }).type === "tool-approval-response"
    )
  );
}

/**
 * Keep a head-start handover's tool-approval tail intact across `prepareMessages`.
 *
 * The handover reshapes the warm step-1's pending tool call into AI SDK's
 * tool-approval round: a `tool-approval-request` on the assistant plus a
 * trailing `tool` message with `tool-approval-response { approved: true }`. The
 * agent's next `streamText` runs `collectToolApprovals`, which ONLY looks at the
 * last message — so that tool row must stay last and unmodified for the pending
 * call to execute. A user `prepareMessages` hook that rewrites or drops the last
 * message (e.g. rolling a provider cache breakpoint onto it) silently breaks the
 * resume: the agent sends a bare `tool_use` and the turn dies with
 * "tool_use ids were found without tool_result". If the hook's input ended with
 * that approval tail, re-assert the original tail as the last message.
 *
 * No-op for every normal turn — only fires when the input genuinely ended with a
 * pending tool-approval response (i.e. a head-start resume).
 * @internal
 */
function preserveToolApprovalTail(
  original: ModelMessage[],
  prepared: ModelMessage[]
): ModelMessage[] {
  const originalTail = original[original.length - 1];
  if (!hasToolApprovalResponse(originalTail)) return prepared;
  // Hook left the exact tail object in place — nothing to do.
  if (prepared[prepared.length - 1] === originalTail) return prepared;
  // Otherwise drop only the trailing approval tail the hook produced (the
  // original moved, or a rewritten copy) and re-append the original so it is
  // last and intact. Older approval rounds deeper in history must survive.
  const withoutMovedOriginal = prepared.filter((m) => m !== originalTail);
  while (hasToolApprovalResponse(withoutMovedOriginal[withoutMovedOriginal.length - 1])) {
    withoutMovedOriginal.pop();
  }
  return [...withoutMovedOriginal, originalTail];
}

/**
 * Apply the prepareMessages hook if one is set in locals.
 * @internal
 */
async function applyPrepareMessages(
  messages: ModelMessage[],
  reason: PrepareMessagesEvent["reason"]
): Promise<ModelMessage[]> {
  const hook = locals.get(chatPrepareMessagesKey);
  if (!hook) return messages;

  const { chatId = "", turn = 0, clientData } = chatEventContext();

  const prepared = await tracer.startActiveSpan(
    "prepareMessages()",
    async () => {
      return hook({ messages, reason, chatId, turn, clientData });
    },
    {
      attributes: {
        [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onStart",
        [SemanticInternalAttributes.COLLAPSED]: true,
        "chat.prepareMessages.reason": reason,
        "chat.prepareMessages.messageCount": messages.length,
      },
    }
  );

  // A user hook must never be able to break the head-start handover resume by
  // disturbing the trailing tool-approval row (see preserveToolApprovalTail).
  return preserveToolApprovalTail(messages, prepared);
}

/**
 * Resolve the `tools` option into a concrete `ToolSet` and cache it in locals so
 * `toModelMessages` can pass it to `convertToModelMessages`. For the function
 * form, invokes the user function with the given context (or the current turn
 * context when no override is passed). Pass an `override` for the boot-time
 * history conversion, which runs before the per-turn context exists and uses
 * the run/continuation payload's `clientData`.
 *
 * Fails closed: a throwing resolver propagates rather than carrying a prior
 * turn's set forward. The function form can gate capabilities by user or flag,
 * so reusing stale tools would leak capabilities. No-op when no `tools` were
 * declared.
 * @internal
 */
async function resolveTurnTools(override?: {
  chatId: string;
  turn: number;
  continuation: boolean;
  clientData: unknown;
}): Promise<void> {
  const option = locals.get(chatToolsOptionKey);
  if (!option) return;

  if (typeof option !== "function") {
    locals.set(chatResolvedToolsKey, option);
    return;
  }

  const ctx = override ?? locals.get(chatTurnContextKey);
  const resolved = await option({
    chatId: ctx?.chatId ?? "",
    turn: ctx?.turn ?? 0,
    continuation: ctx?.continuation ?? false,
    clientData: ctx?.clientData,
  });
  locals.set(chatResolvedToolsKey, resolved);
}

/**
 * Read the current compaction state. Returns the summary and base message count
 * if compaction has occurred in this turn, or `undefined` if not.
 *
 * Use in a custom `prepareStep` to rebuild from a previous compaction:
 * ```ts
 * const state = chat.getCompactionState();
 * if (state) {
 *   return { messages: [{ role: "user", content: state.summary }, ...newMsgs] };
 * }
 * ```
 */
function getCompactionState(): CompactionState | undefined {
  return locals.get(chatCompactionStateKey);
}

/**
 * Low-level compaction for use inside a custom `prepareStep`.
 *
 * Handles the full decision tree: first step, already-compacted rebuild,
 * boundary safety, threshold check, summarization, stream chunks, state
 * storage, and accumulator update.
 *
 * Returns a `CompactResult` — inspect `result.type` to see what happened,
 * or convert to a prepareStep return with `result.type === "skipped" ? undefined : result`.
 *
 * @example
 * ```ts
 * prepareStep: async ({ messages, steps, responseMessages }) => {
 *   // your custom logic here...
 *   const result = await chat.compact(messages, steps, {
 *     responseMessages, // needed on AI SDK 7 to rebuild the steps after a compaction
 *     threshold: 80_000,
 *     summarize: async (msgs) => generateText({ model, messages: msgs }).then(r => r.text),
 *   });
 *   if (result.type === "compacted") {
 *     logger.info("Compacted!", { summary: result.summary });
 *   }
 *   return result.type === "skipped" ? undefined : result;
 * },
 * ```
 */
async function chatCompact(
  messages: ModelMessage[],
  steps: CompactionStep[],
  options: CompactOptions
): Promise<CompactResult> {
  const currentStep = steps.at(-1);

  // First step — nothing to check
  if (!currentStep) {
    return { type: "skipped" };
  }

  // Already compacted — rebuild from summary + new response messages
  const state = locals.get(chatCompactionStateKey);
  if (state && isStepBoundarySafe(currentStep)) {
    return {
      type: "rebuilt",
      messages: await applyPrepareMessages(
        [
          { role: "user" as const, content: state.summary },
          ...generationResponseMessages({
            steps,
            responseMessages: options.responseMessages,
          }).slice(state.baseResponseMessageCount),
        ],
        "compaction-rebuild"
      ),
    };
  }

  // Boundary unsafe — skip
  if (!isStepBoundarySafe(currentStep)) {
    return { type: "skipped" };
  }

  const totalTokens = currentStep.usage.totalTokens;
  const inputTokens = currentStep.usage.inputTokens;
  const outputTokens = currentStep.usage.outputTokens;

  const turnCtx = chatEventContext();
  const stepNumber = steps.length - 1;

  const shouldTrigger = options.shouldCompact
    ? await options.shouldCompact({
        messages,
        totalTokens,
        inputTokens,
        outputTokens,
        usage: currentStep.usage,
        source: "inner",
        stepNumber,
        steps,
        ...turnCtx,
      })
    : totalTokens != null && options.threshold != null && totalTokens > options.threshold;

  if (!shouldTrigger) {
    return { type: "skipped" };
  }

  const result = await tracer.startActiveSpan(
    "context compaction",
    async (span) => {
      const compactionId = generateMessageId();
      let summary!: string;

      const { waitUntilComplete } = chatStream.writer({
        spanName: "stream compaction chunks",
        collapsed: true,
        execute: async ({ write, merge }) => {
          // Control chunks aren't part of UIMessageChunk's discriminated
          // union but flow on the same session.out so subscribers can
          // intercept them — cast on the way out.
          write({ type: "step-start" } as unknown as UIMessageChunk);
          write({
            type: "data-compaction",
            id: compactionId,
            data: { status: "compacting", totalTokens },
            transient: true,
          });

          // Generate summary
          summary = await options.summarize(messages);

          // Store state in locals for subsequent steps
          locals.set(chatCompactionStateKey, {
            summary,
            baseResponseMessageCount: generationResponseMessages({
              steps,
              responseMessages: options.responseMessages,
            }).length,
            baseResponseStepCount: steps.length,
          });

          // Set model-only override — UI messages stay intact for persistence.
          // The summary becomes the model message history for the next turn,
          // while accumulatedUIMessages keeps the full conversation for display.
          locals.set(chatOverrideModelMessagesKey, [
            {
              role: "assistant" as const,
              content: [{ type: "text" as const, text: `[Conversation summary]\n\n${summary}` }],
            },
          ]);

          // Fire onCompacted hook — pass the existing writer so the callback
          // can write custom chunks without creating a separate stream.
          const onCompactedHook = locals.get(chatOnCompactedKey);
          if (onCompactedHook) {
            await onCompactedHook({
              ctx: locals.get(chatAgentRunContextKey)!,
              summary,
              messages,
              messageCount: messages.length,
              usage: currentStep.usage,
              totalTokens,
              inputTokens,
              outputTokens,
              stepNumber,
              ...turnCtx,
              writer: { write, merge },
            });
          }

          write({
            type: "data-compaction",
            id: compactionId,
            data: { status: "complete", totalTokens },
            transient: true,
          });
          write({ type: "finish-step" });
        },
      });
      await waitUntilComplete();

      // Set attributes after we have the summary
      span.setAttribute("compaction.summary_length", summary.length);

      return {
        type: "compacted" as const,
        messages: await applyPrepareMessages(
          [{ role: "user" as const, content: summary }],
          "compaction-result"
        ),
        summary,
      };
    },
    {
      attributes: {
        [SemanticInternalAttributes.STYLE_ICON]: "tabler-scissors",
        "compaction.threshold": options.threshold,
        "compaction.total_tokens": totalTokens ?? 0,
        "compaction.input_tokens": inputTokens ?? 0,
        "compaction.message_count": messages.length,
        "compaction.step_number": stepNumber,
        ...(turnCtx?.chatId ? { "compaction.chat_id": turnCtx.chatId } : {}),
        ...(turnCtx?.turn != null ? { "compaction.turn": turnCtx.turn } : {}),
        ...accessoryAttributes({
          items: [
            { text: `${totalTokens ?? 0} tokens`, variant: "normal" },
            { text: `${messages.length} msgs`, variant: "normal" },
          ],
          style: "codepath",
        }),
      },
    }
  );

  return result;
}

/**
 * Returns a `prepareStep` function that handles context compaction automatically.
 *
 * Monitors token usage between tool-call steps. When `totalTokens` exceeds
 * the threshold, generates a summary via `summarize()`, replaces the message
 * history, and emits `data-compaction` stream chunks for the frontend.
 *
 * @example
 * ```ts
 * return streamText({
 *   ...chat.toStreamTextOptions({ registry }),
 *   messages: chat.addCacheBreaks(messages),
 *   prepareStep: chat.compactionStep({
 *     threshold: 80_000,
 *     summarize: async (messages) => {
 *       return generateText({ model, messages: [...messages, { role: "user", content: "Summarize." }] })
 *         .then((r) => r.text);
 *     },
 *   }),
 *   tools: { ... },
 * });
 * ```
 */
function chatCompactionStep(
  options: CompactionOptions
): (args: {
  messages: ModelMessage[];
  steps: CompactionStep[];
  responseMessages?: ModelMessage[];
}) => Promise<{ messages: ModelMessage[] } | undefined> {
  return async ({ messages, steps, responseMessages }) => {
    const result = await chatCompact(messages, steps, { ...options, responseMessages });
    return result.type === "skipped" ? undefined : result;
  };
}

// ---------------------------------------------------------------------------
// Steering queue drain — shared by toStreamTextOptions, session, accumulator
// ---------------------------------------------------------------------------

/** What a steering drain produced: what to send now, and what it consumed. */
type DrainedSteering = {
  /** Model messages to add to this step's prompt. */
  injected: ModelMessage[];
  /** The UI messages the drain consumed, for the caller to record. */
  claimed: UIMessage[];
};

const EMPTY_DRAIN: DrainedSteering = { injected: [], claimed: [] };

/**
 * The model messages to record for one claimed message. Without `prepare`
 * each entry's own conversion is used. With it, `prepare` returned one list
 * for the whole batch, so the first claimed message carries all of it and the
 * rest carry none, which keeps the total exactly what the model received.
 */
function modelFormOf(m: UIMessage, batch: UIMessage[], injected: ModelMessage[]): ModelMessage[] {
  return batch[0] === m ? injected : [];
}

/**
 * Record a prepared injection and write its marker into the response, so the
 * model lane rebuilds it at the step boundary where the model received it.
 */
function markInjection(
  steps: CompactionStep[],
  messageIds: string[],
  messages: ModelMessage[],
  markerMessages: Array<{ id: string; text: string }>,
  kind?: "background",
  id: string = generateMessageId()
): void {
  const injections = locals.get(chatSteeringInjectionsKey) ?? new Map();
  injections.set(id, { id, messageIds, messages, ...(kind ? { kind } : {}) });
  locals.set(chatSteeringInjectionsKey, injections);
  const response = managedResponse();
  // prepareStep can run ahead of the UI consumer. Admit the marker only
  // once the actual preceding finish-step chunk has entered this stream.
  response.afterToolStep(
    steps.at(-1)?.content.flatMap((part) => (part.toolCallId ? [part.toolCallId] : [])) ?? []
  );
  response.writeData({
    type: kind === "background" ? BACKGROUND_INJECTION_TYPE : PENDING_MESSAGE_INJECTED_TYPE,
    id,
    data: { messageIds, messages: markerMessages },
  });
}

/**
 * Drain the steering queue as a batch. Calls `shouldInject` once with all
 * pending messages. If it returns true, calls `prepareMessages` once to
 * transform the batch, then clears the queue.
 * Returns the model messages to inject and the UI messages actually claimed.
 *
 * `claimed` is returned rather than only published to locals because each
 * surface files it somewhere different: `chat.agent` has an accumulator in
 * locals, while `chat.createSession` keeps its own. Publishing to locals alone
 * is silently a no-op for any surface that never set the key.
 * @internal
 */
async function drainSteeringQueue(
  config: PendingMessagesOptions,
  messages: ModelMessage[],
  steps: CompactionStep[],
  queueOverride?: SteeringQueueEntry[]
): Promise<DrainedSteering> {
  const queue = queueOverride ?? locals.get(chatSteeringQueueKey);
  if (!queue || queue.length === 0) return EMPTY_DRAIN;

  const ctx = locals.get(chatTurnContextKey);
  const stepNumber = steps.length - 1;
  /**
   * Snapshot, because `shouldInject` and `prepare` can await. A record arriving
   * during either is not in this batch, so it must not be consumed by it: the
   * callbacks never saw it and could not have injected it, and taking it would
   * lose a message that should become a later turn instead.
   */
  const batch = [...queue];
  const uiMessages = batch.map((e) => e.uiMessage);

  const batchEvent: PendingMessagesBatchEvent = {
    messages: uiMessages,
    modelMessages: messages,
    steps,
    stepNumber,
    chatId: ctx?.chatId ?? "",
    turn: ctx?.turn ?? 0,
    clientData: ctx?.clientData,
  };

  // Call shouldInject once for the whole batch
  const shouldInject = config.shouldInject ? await config.shouldInject(batchEvent) : false;

  if (!shouldInject) return EMPTY_DRAIN;

  const textOfUIMessage = (m: UIMessage) =>
    (m.parts ?? [])
      .filter((p: any) => p.type === "text")
      .map((p: any) => p.text)
      .join("") || "";
  // Span attributes describe the offered batch; the chunk and callback below
  // describe what was actually claimed and injected.
  const messageTexts = uiMessages.map(textOfUIMessage);

  return tracer.startActiveSpan(
    "pending message injected",
    async () => {
      /**
       * Claim before transforming, and inject only what was claimed.
       *
       * Injection is the point of consumption: the records were only observed
       * on arrival, so they are still queued on the router and still holding
       * the resume floor, and taking them here is what stops the same message
       * also being answered as a later turn. A declined batch never reaches
       * this line, so its records stay queued and become later turns, which is
       * what "messages queue for the next turn" means.
       *
       * A failed claim means something else already consumed that record while
       * `shouldInject` was awaiting, so it is already being answered as a turn
       * of its own. Injecting it as well would process the same message twice.
       * An entry with no `seqNum` did not come from a channel record (the
       * accumulator's own queue), so there is nothing to claim and it is kept.
       */
      const router = chatInputRouter();
      const claimed: SteeringQueueEntry[] = [];
      const takenRecords: SessionStreamRecord[] = [];
      for (const entry of batch) {
        if (entry.claim) {
          if (entry.claim()) claimed.push(entry);
          continue;
        }
        if (entry.seqNum === undefined) {
          claimed.push(entry);
          continue;
        }
        const record = router.take(CHAT_ROUTE_MESSAGES, entry.seqNum);
        if (!record) continue;
        takenRecords.push(record);
        claimed.push(entry);
      }
      for (const entry of claimed) {
        const at = queue.indexOf(entry);
        if (at !== -1) queue.splice(at, 1);
      }

      if (claimed.length === 0) return EMPTY_DRAIN;

      /**
       * Give the claim back if the transform fails. `prepare` is caller code and
       * can throw; the records have already left the router by this point, so
       * without returning them a failed transform would consume the messages and
       * they would never be answered at all.
       */
      const releaseClaim = () => {
        for (const record of takenRecords) router.untake(CHAT_ROUTE_MESSAGES, record);
        for (const entry of claimed) entry.release?.();
        for (const entry of claimed) if (!queue.includes(entry)) queue.push(entry);
      };

      const claimedUIMessages = claimed.map((e) => e.uiMessage);
      let injected: ModelMessage[];
      try {
        injected = config.prepare
          ? await config.prepare({ ...batchEvent, messages: claimedUIMessages })
          : claimed.flatMap((e) => e.modelMessages);
      } catch (err) {
        releaseClaim();
        throw err;
      }

      // These messages get no turn of their own: what the turn writes from here
      // answers them. Say so on `.out`, so a reader waiting on one of them takes
      // the rest of this turn rather than finding it belongs to someone else.
      // The join record is appended directly, so the previous step's batched tail
      // can land after it; the injection chunk written below is ordered with that
      // tail, so the record names it for a reader to start after. Only when the
      // managed response carries the step output: with a raw pipe (`chat.pipe`) or
      // a surface that pipes the model itself, the chunk goes out on a pipe of its
      // own and can land after the step it should precede, so the record names none
      // and the reader starts at the next `start-step`.
      const injectionId =
        injected.length > 0 && managedResponse().ordersStepOutput ? generateMessageId() : undefined;
      const joinedSeqs = claimed.flatMap((e) => (e.seqNum === undefined ? [] : [e.seqNum]));
      if (joinedSeqs.length > 0) {
        await writeTurnJoinChunk(joinedSeqs, injectionId);
      }

      const injectedIds = locals.get(chatInjectedMessageIdsKey);
      if (injectedIds) {
        for (const m of claimedUIMessages) injectedIds.add(m.id);
      }

      // Record them as part of the conversation.
      //
      // The model has them and the browser has them; without this the
      // accumulator does not, so they reach neither `uiMessages` nor
      // `newUIMessages` on `onTurnComplete` and an app that persists from there
      // silently loses the instruction the answer was shaped by. Appending here
      // rather than at turn end keeps them in the order they happened: after the
      // message that started the turn, before the response that answers it.
      //
      // De-duplicated by id because a step boundary can drain more than once per
      // turn, and because a message that failed to inject falls back to becoming
      // its own turn, where it is accumulated the normal way.
      const currentUIMessages = locals.get(chatCurrentUIMessagesKey);
      const turnNew = locals.get(chatTurnNewUIMessagesKey);
      for (const m of claimedUIMessages) {
        if (currentUIMessages && !currentUIMessages.some((existing) => existing.id === m.id)) {
          currentUIMessages.push(m);
        }
        if (turnNew && !turnNew.some((existing) => existing.id === m.id)) {
          turnNew.push(m);
        }
      }
      if (claimedUIMessages.length > 0 && currentUIMessages) {
        const pendingSteer = locals.get(chatPendingSteerKey) ?? [];
        for (const m of claimedUIMessages) {
          if (!pendingSteer.some((existing) => existing.ui.id === m.id)) {
            pendingSteer.push({ ui: m, model: modelFormOf(m, claimedUIMessages, injected) });
          }
        }
        locals.set(chatPendingSteerKey, pendingSteer);
      }

      if (injected.length > 0) {
        markInjection(
          steps,
          claimedUIMessages.map((m) => m.id),
          injected,
          claimedUIMessages.map((m) => ({ id: m.id, text: textOfUIMessage(m) })),
          undefined,
          injectionId
        );
      }

      // Fire onInjected callback
      if (config.onInjected && injected.length > 0) {
        try {
          await config.onInjected({
            messages: claimedUIMessages,
            injectedModelMessages: injected,
            chatId: ctx?.chatId ?? "",
            turn: ctx?.turn ?? 0,
            clientData: ctx?.clientData,
            stepNumber,
          });
        } catch {
          /* non-fatal */
        }
      }

      return { injected, claimed: claimedUIMessages };
    },
    {
      attributes: {
        [SemanticInternalAttributes.STYLE_ICON]: "tabler-message-forward",
        "pending.message_count": uiMessages.length,
        "pending.step_number": stepNumber,
        ...(ctx?.recordUserMessage === false ? {} : { "pending.messages": messageTexts }),
        ...(ctx?.chatId ? { "pending.chat_id": ctx.chatId } : {}),
        ...(ctx?.turn != null ? { "pending.turn": ctx.turn } : {}),
        ...accessoryAttributes({
          items: [
            {
              text: `${uiMessages.length} message${uiMessages.length === 1 ? "" : "s"}`,
              variant: "normal",
            },
            { text: `between steps ${stepNumber} and ${stepNumber + 1}`, variant: "normal" },
          ],
          style: "codepath",
        }),
      },
    }
  );
}

// ---------------------------------------------------------------------------
// chat.isCompactionSafe — check if it's safe to compact messages
// ---------------------------------------------------------------------------

/**
 * Checks whether it's safe to compact the message history. Returns `false`
 * if any tool calls are in-flight (incomplete tool invocations without results).
 *
 * Call before `chat.setMessages()` to avoid corrupting tool-call state.
 */
function isCompactionSafe(messages: UIMessage[]): boolean {
  for (const msg of messages) {
    if (msg.role !== "assistant") continue;
    for (const part of msg.parts as any[]) {
      if (part.type === "tool-invocation") {
        const state = part.toolInvocation?.state ?? part.state;
        if (state !== "result" && state !== "error") {
          return false;
        }
      }
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// chat.prompt — store and retrieve a resolved prompt for the current run
// ---------------------------------------------------------------------------

/**
 * A resolved prompt stored via `chat.prompt.set()`. Either a full `ResolvedPrompt`
 * from `prompts.define().resolve()`, or a lightweight wrapper around a plain string.
 */
export type ChatPromptValue =
  | ResolvedPrompt
  | {
      text: string;
      model: undefined;
      config: undefined;
      promptId: string;
      version: number;
      labels: string[];
      toAISDKTelemetry: (additionalMetadata?: Record<string, string>) => {
        experimental_telemetry: { isEnabled: true; metadata: Record<string, string> };
      };
    };

/** @internal */
const chatPromptKey = locals.create<ChatPromptValue>("chat.prompt");

/**
 * @internal Provider options attached to the system message that
 * `toStreamTextOptions()` builds from the stored prompt — lets a provider cache
 * the system block. Stored separately so it works for both the `ResolvedPrompt`
 * and plain-string forms without mutating the prompt object.
 */
const chatPromptProviderOptionsKey = locals.create<ProviderMetadata | undefined>(
  "chat.prompt.providerOptions"
);

/**
 * Options for `chat.prompt.set()`.
 */
export type SetChatPromptOptions = {
  /**
   * Provider options attached to the system prompt so a provider can cache it.
   * The most common use is an Anthropic prompt-cache breakpoint on the (large,
   * stable) system block — see the prompt-caching guide. Carried through to
   * `chat.toStreamTextOptions()` automatically; a `systemProviderOptions` /
   * `cacheControl` passed there overrides this.
   *
   * @example
   * chat.prompt.set(SYSTEM_PROMPT, {
   *   providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
   * });
   */
  providerOptions?: ProviderMetadata;
};

/**
 * Store a resolved prompt (or plain string) for the current run.
 * Call from any hook (`onPreload`, `onChatStart`, `onTurnStart`) or `run()`.
 */
function setChatPrompt(resolved: ResolvedPrompt | string, options?: SetChatPromptOptions): void {
  if (typeof resolved === "string") {
    locals.set(chatPromptKey, {
      text: resolved,
      model: undefined,
      config: undefined,
      promptId: "",
      version: 0,
      labels: [],
      toAISDKTelemetry: () => ({
        experimental_telemetry: { isEnabled: true, metadata: {} },
      }),
    });
  } else {
    locals.set(chatPromptKey, resolved);
  }

  // Always overwrite the slot (even with undefined) so a later prompt.set with
  // no options clears a previous prompt's cache opt-in rather than leaking it.
  locals.set(chatPromptProviderOptionsKey, options?.providerOptions);
}

/**
 * Read the stored prompt. Throws if `chat.prompt.set()` has not been called.
 */
function getChatPrompt(): ChatPromptValue {
  const prompt = locals.get(chatPromptKey);
  if (!prompt) {
    throw new Error(
      "chat.prompt() called before chat.prompt.set(). Set a prompt in onPreload, onChatStart, onTurnStart, or run() first."
    );
  }
  return prompt;
}

// ---------------------------------------------------------------------------
// chat.skills — store resolved agent skills and inject them into streamText
// ---------------------------------------------------------------------------

/** @internal */
const chatSkillsKey = locals.create<ResolvedSkill[]>("chat.skills");

/**
 * Store resolved skills for the current run. Call from any hook
 * (`onPreload`, `onChatStart`, `onTurnStart`) or `run()`.
 */
function setChatSkills(skills: ResolvedSkill[]): void {
  locals.set(chatSkillsKey, skills);
}

/** Read the stored skills. Returns `undefined` if none set. */
function getChatSkills(): ResolvedSkill[] | undefined {
  return locals.get(chatSkillsKey);
}

/**
 * Build the system-prompt preamble advertising available skills. Only the
 * frontmatter description surfaces here — full SKILL.md body is loaded
 * on-demand via the `loadSkill` tool.
 */
function buildSkillsSystemPrompt(skills: ResolvedSkill[]): string {
  if (skills.length === 0) return "";
  const lines = skills.map((s) => `- ${s.frontmatter.name}: ${s.frontmatter.description}`);
  return [
    "Available skills (call `loadSkill` to read the full instructions before using one):",
    ...lines,
  ].join("\n");
}

/** Resolve a skill by its frontmatter `name`. */
function findSkillByName(skills: ResolvedSkill[], name: string): ResolvedSkill | undefined {
  return skills.find((s) => s.frontmatter.name === name);
}

/**
 * Build the three tools we auto-inject into `streamText` when skills are
 * set: `loadSkill`, `readFile`, `bash`. Scoped per-skill by name.
 *
 * Exported so callers can use the same tools outside the auto-wired path
 * (e.g. in a `chat.createSession` loop with custom streamText).
 */
export function buildSkillTools(skills: ResolvedSkill[]): Record<string, Tool> {
  const loadSkill = aiTool({
    description:
      "Load the full instructions for a skill by its name. Call this first before using a skill.",
    inputSchema: jsonSchema<{ name: string }>({
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "The `name` field from the skill's frontmatter.",
        },
      },
      required: ["name"],
      additionalProperties: false,
    } as JSONSchema7),
    execute: async ({ name }: { name: string }) => {
      const skill = findSkillByName(skills, name);
      if (!skill) {
        return {
          error: `Skill "${name}" not found. Available: ${skills
            .map((s) => s.frontmatter.name)
            .join(", ")}`,
        };
      }
      return {
        name: skill.frontmatter.name,
        description: skill.frontmatter.description,
        body: skill.body,
        path: skill.path,
      };
    },
  });

  const readFile = aiTool({
    description:
      "Read a file from a skill's bundled folder. Paths must be relative to the skill's root.",
    inputSchema: jsonSchema<{ skill: string; path: string }>({
      type: "object",
      properties: {
        skill: { type: "string", description: "The skill's name (from frontmatter)." },
        path: {
          type: "string",
          description:
            "Relative path inside the skill folder (e.g. `references/citation-style.md`).",
        },
      },
      required: ["skill", "path"],
      additionalProperties: false,
    } as JSONSchema7),
    execute: async ({ skill: skillName, path: relPath }: { skill: string; path: string }) => {
      const skill = findSkillByName(skills, skillName);
      if (!skill) {
        return { error: `Skill "${skillName}" not found.` };
      }
      try {
        return await readFileInSkill({
          skillPath: skill.path,
          relativePath: relPath,
        });
      } catch (err) {
        return { error: (err as Error).message };
      }
    },
  });

  const bash = aiTool({
    description:
      "Run a bash command inside a skill's bundled folder. Use this to invoke the skill's scripts. The working directory is the skill's root.",
    inputSchema: jsonSchema<{ skill: string; command: string }>({
      type: "object",
      properties: {
        skill: { type: "string", description: "The skill's name (from frontmatter)." },
        command: {
          type: "string",
          description:
            "Bash command to run. Relative script paths resolve against the skill's root.",
        },
      },
      required: ["skill", "command"],
      additionalProperties: false,
    } as JSONSchema7),
    execute: async (
      { skill: skillName, command }: { skill: string; command: string },
      { abortSignal }: { abortSignal?: AbortSignal } = {}
    ) => {
      const skill = findSkillByName(skills, skillName);
      if (!skill) {
        return { error: `Skill "${skillName}" not found.` };
      }
      try {
        return await runBashInSkill({
          skillPath: skill.path,
          command,
          abortSignal,
        });
      } catch (err) {
        return { error: (err as Error).message };
      }
    },
  });

  return { loadSkill, readFile, bash };
}

/**
 * Options for {@link toStreamTextOptions}.
 */
export type ToStreamTextOptionsOptions = {
  /**
   * A base system prompt, used when `chat.prompt.set()` has not supplied one.
   * `chat.agent({ system })` and a `system` passed to the managed `streamText`
   * both arrive here.
   */
  system?: string | SystemModelMessage;
  /** Additional telemetry metadata merged into `experimental_telemetry.metadata`. */
  telemetry?: Record<string, string>;
  /**
   * An AI SDK provider registry (from `createProviderRegistry`) or any object
   * with a `languageModel(id)` method. When provided and the stored prompt has
   * a `model` string, the resolved `LanguageModel` is included in the returned
   * options so `streamText` uses it directly.
   *
   * The model string should use the `"provider:model-id"` format
   * (e.g. `"openai:gpt-4o"`, `"anthropic:claude-sonnet-4-6"`).
   */
  registry?: { languageModel(modelId: string): unknown };
  /**
   * User-defined tools to merge alongside the auto-injected skill tools
   * (`loadSkill`, `readFile`, `bash`). User tools win on name conflicts.
   *
   * If you don't pass `tools` here and skills are set, the returned options
   * will include just the skill tools — spread after any `tools` you pass
   * directly to `streamText` and they'll be replaced. Easiest: pass all
   * your tools here.
   */
  tools?: Record<string, Tool>;
  /**
   * Provider options attached to the system prompt so a provider can cache it.
   * When set (or when {@link cacheControl} or `chat.prompt.set`'s
   * `providerOptions` is set), `system` is returned as a structured
   * `SystemModelMessage` carrying these options instead of a plain string —
   * letting providers like Anthropic apply prompt caching to the (large,
   * stable) system block, which is the single highest-value cache target.
   *
   * Overrides any `providerOptions` set on `chat.prompt.set()`.
   *
   * @example
   * chat.toStreamTextOptions({
   *   systemProviderOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
   * });
   */
  systemProviderOptions?: ProviderMetadata;
  /**
   * Anthropic-only convenience for {@link systemProviderOptions}: caches the
   * system prompt with the given cache breakpoint. Equivalent to
   * `systemProviderOptions: { anthropic: { cacheControl } }`. For other
   * providers (e.g. Amazon Bedrock's `cachePoint`), use `systemProviderOptions`.
   *
   * @example
   * chat.toStreamTextOptions({ cacheControl: { type: "ephemeral" } });
   */
  cacheControl?: SystemCacheControl;
};

/**
 * Anthropic prompt-cache breakpoint shape (`providerOptions.anthropic.cacheControl`).
 * `ttl` defaults to the 5-minute cache; `"1h"` selects the 1-hour cache.
 */
export type SystemCacheControl = { type: "ephemeral"; ttl?: "5m" | "1h" };

/**
 * Returns an options object ready to spread into `streamText()`.
 *
 * Includes `system`, `experimental_telemetry`, and any config fields
 * (temperature, maxTokens, etc.) from the stored prompt.
 *
 * When a `registry` is provided and the prompt has a `model` string,
 * the resolved `LanguageModel` is included as `model`.
 *
 * If no prompt has been set, returns `{}` (no-op spread).
 */
/**
 * The AI SDK's own `streamText` signature, borrowed rather than restated.
 *
 * The peer range spans `ai` v5, v6 and v7, whose `streamText` options differ.
 * Describing the shape here would drift against all three; `typeof` resolves to
 * whichever version the user installed, so generics, overloads and tool
 * inference are exactly theirs.
 */
type AiStreamTextFn = typeof aiStreamTextSignature;

/**
 * The `streamText` handed to a `chat.agent` `run()`, carrying the agent's
 * managed options.
 *
 * Exported so a loop factored out of `run` can take it as a parameter and keep
 * them: `function loop(messages: ModelMessage[], streamText: ChatStreamText)`.
 */
export type ChatStreamText = AiStreamTextFn;

/**
 * A `streamText` with the agent's managed options already applied.
 *
 * Handed to `run()` so the managed state cannot be missed by omission. Spreading
 * `chat.toStreamTextOptions()` is still supported and equivalent; this exists
 * because forgetting the spread silently drops the managed prompt, the skill
 * tools, telemetry, and the `prepareStep` that delivers steering, compaction and
 * conversational injection.
 *
 * Caller options win for everything the caller owns (model, messages, signal,
 * stopWhen). The three that would otherwise clobber managed behaviour are
 * merged instead of replaced:
 *
 * - `tools` are passed into the helper, so skill tools survive.
 * - `prepareStep` is composed after the managed one, so a caller's per-step
 *   overrides apply on top of steering and compaction instead of disabling them.
 *
 * `system` may be set at the call site, on `chat.agent({ system })`, or
 * through `chat.prompt.set()`, but only in one of them. Setting it in two
 * places throws: no shape merges two system values on every supported
 * version, and dropping one silently is the failure this seam exists to
 * prevent. Injected instructions append to whichever one is in play.
 */
/**
 * The agent-level managed options (`registry`, `system`, `cacheControl`,
 * `systemProviderOptions`), published for the run so that
 * `chat.toStreamTextOptions()` applies them too. Without this only the bound
 * `streamText` saw them, and the documented spread form silently ran without
 * the agent's system prompt or model.
 */
const chatAgentManagedConfigKey = locals.create<ManagedStreamTextConfig>("chat.agentManagedConfig");

type ManagedStreamTextConfig = {
  registry?: ToStreamTextOptionsOptions["registry"];
  system?: ToStreamTextOptionsOptions["system"];
  cacheControl?: ToStreamTextOptionsOptions["cacheControl"];
  systemProviderOptions?: ToStreamTextOptionsOptions["systemProviderOptions"];
  /** The agent's resolved tools, used when the call site names no `tools` of its own. */
  tools?: ToolSet;
};

/**
 * The caller's `streamText` options merged with the agent's managed ones.
 *
 * Pure, and separate from the call so it can be asserted directly: everything
 * the caller did not name has to survive the merge, and the way to be sure of
 * that is to look at the merged object rather than at what the model received.
 */
function buildManagedStreamTextOptions(
  options: Record<string, unknown>,
  config: ManagedStreamTextConfig
): Record<string, unknown> {
  const {
    registry,
    system: agentSystem,
    cacheControl,
    systemProviderOptions,
    tools: agentTools,
  } = config;

  /**
   * Only the three keys that collide are intercepted. Everything else, telemetry
   * included, stays in `rest` and reaches `streamText` untouched, with the
   * caller's value winning because `rest` is spread after `managed`. Pulling a
   * key out to "handle" it is how a caller's option gets silently dropped.
   */
  const {
    tools,
    system: callerSystem,
    prepareStep: callerPrepareStep,
    experimental_download: callerDownload,
    ...rest
  } = options as Record<string, any>;

  const managed = toStreamTextOptions(
    {
      registry,
      system: (callerSystem as ToStreamTextOptionsOptions["system"]) ?? agentSystem,
      cacheControl,
      systemProviderOptions,
      /**
       * A call site that names `tools` replaces the agent's set rather than
       * adding to it, so narrowing the tools for one call still works. Omitting
       * `tools` falls back to the agent's, which is what an `onAction`
       * regenerate needs: without it a regenerated answer can call nothing.
       */
      tools: (tools ?? agentTools) as Record<string, Tool> | undefined,
    },
    false
  );

  const promptSystem = locals.get(chatPromptKey)?.text;

  /**
   * Two managed sources conflict too, not only a caller against a managed one.
   * `toStreamTextOptions` resolves `prompt?.text || agentSystem`, so the prompt
   * would win and `chat.agent({ system })` would go nowhere.
   */
  if (promptSystem && agentSystem) {
    throw new Error(
      "chat.agent: `system` is set both on chat.agent({ system }) and by chat.prompt.set(), and only one " +
        "of them can apply. The prompt would win and the agent's `system` would go nowhere. Keep it in one " +
        "place, and add per-turn context with chat.inject({ role: 'system' })."
    );
  }

  const managedSystem = promptSystem || agentSystem;
  if (callerSystem !== undefined && managedSystem) {
    throw new Error(
      "chat.agent: `system` is already set " +
        (promptSystem ? "by chat.prompt.set()" : "on chat.agent({ system })") +
        ", so it cannot also be passed to the `streamText` given to run(). Set it in one place, and add " +
        "per-turn context with chat.inject({ role: 'system' }) rather than a second system value."
    );
  }

  const managedPrepareStep = managed.prepareStep as ((arg: any) => Promise<any> | any) | undefined;
  if (typeof callerPrepareStep === "function") {
    managed.prepareStep = async (arg: any) => {
      const first = managedPrepareStep ? await managedPrepareStep(arg) : undefined;
      const second = await callerPrepareStep({ ...arg, ...(first ?? {}) });
      return { ...(first ?? {}), ...(second ?? {}) };
    };
  }

  if (typeof managed.prepareStep === "function") {
    managed.prepareStep = retainStepMessages(managed.prepareStep as any);
  }

  if (typeof callerDownload === "function") {
    const channelDownload = locals.get(chatChannelDownloadKey);
    managed.experimental_download = channelDownload
      ? channelAwareDownload(channelDownload, callerDownload)
      : callerDownload;
  }
  return { ...managed, ...rest };
}

/** @internal Test hook for {@link buildManagedStreamTextOptions}. */
export const __buildManagedStreamTextOptionsForTests = buildManagedStreamTextOptions;

/**
 * A call a Head Start route approved on the user's behalf runs only if the tools this `streamText`
 * call has do not need the user for it. When one does, the hold is recorded for the turn loop first
 * and the call throws before reaching the AI SDK, so nothing runs; every other call passes through
 * untouched, after one read of the pending step.
 *
 * Decided once, by the call that runs the handed-over step (its `messages` or `prompt` carry the
 * step): a call that does not, such as a prompt-only title call, leaves the decision to `run`'s real
 * call, and a later call after the step ran (another tool set) is not the step's to hold.
 */
function holdOnHandoverApproval<T extends Record<string, unknown>>(options: T): T {
  // The AI SDK reads approvals from `messages`, or from `prompt` when that is a message array
  // (a string `prompt` carries none).
  const messages = options.messages ?? (Array.isArray(options.prompt) ? options.prompt : undefined);
  const rules = {
    tools: options.tools,
    toolApproval: options.toolApproval,
    toolsContext: options.toolsContext,
    runtimeContext: options.runtimeContext,
    experimental_context: options.experimental_context,
  };
  const pending = locals.get(chatHandoverPendingPartialKey);
  if (!pending) {
    // The step already ran in this `run`. A later call that still carries its synthetic approvals
    // (no results) would have the AI SDK run an approved call again, unasked, with a tool that
    // needs the user: refuse it before the AI SDK sees it.
    const ran = locals.get(chatHandoverRanStepKey);
    if (ran && decideHandoverReplay(messages, ran, rules)) {
      throw new HandoverStepReplayError();
    }
    return options;
  }
  if (!handoverStepCarried(messages, pending)) return options;
  const needsUser = decideHandoverHoldNow(messages, rules);
  if (!needsUser) {
    // Allowed: the step has run once these tools can execute any of its calls (the AI SDK runs those
    // and skips the rest). Tools that can execute none of them, such as schemas with no executor,
    // leave the step to the `run` call that can run it.
    if (handoverToolsCanRunAnyOfStep(messages, pending, options.tools, options.toolApproval)) {
      locals.set(chatHandoverPendingPartialKey, undefined);
      locals.set(chatHandoverRanStepKey, pending);
    }
    return options;
  }
  locals.set(chatHandoverBoundHoldKey, true);
  throw new HandoverHeldSignal();
}

function createBoundStreamText(
  registry: ToStreamTextOptionsOptions["registry"] | undefined,
  agentSystem: ToStreamTextOptionsOptions["system"] | undefined,
  agentCacheControl: ToStreamTextOptionsOptions["cacheControl"] | undefined,
  agentSystemProviderOptions: ToStreamTextOptionsOptions["systemProviderOptions"] | undefined
): AiStreamTextFn {
  const bound = (options: Record<string, unknown> = {}) =>
    aiStreamText(
      holdOnHandoverApproval(
        buildManagedStreamTextOptions(options, {
          registry,
          system: agentSystem,
          cacheControl: agentCacheControl,
          systemProviderOptions: agentSystemProviderOptions,
          /** Read per call, so per-turn tools resolved after binding are included. */
          tools: locals.get(chatResolvedToolsKey),
        })
      ) as any
    );

  return bound as unknown as AiStreamTextFn;
}

function toStreamTextOptions(
  options?: ToStreamTextOptionsOptions,
  retain = true
): Record<string, unknown> {
  const agentDefaults = locals.get(chatAgentManagedConfigKey);
  if (agentDefaults) {
    options = {
      registry: agentDefaults.registry,
      system: agentDefaults.system,
      cacheControl: agentDefaults.cacheControl,
      systemProviderOptions: agentDefaults.systemProviderOptions,
      ...options,
    };
  }
  const prompt = locals.get(chatPromptKey);
  const skills = locals.get(chatSkillsKey);
  const result: Record<string, unknown> = {};

  // Build the combined system prompt: stored prompt + skills preamble.
  const baseSystem = options?.system;
  const baseSystemText =
    typeof baseSystem === "string"
      ? baseSystem
      : typeof baseSystem?.content === "string"
        ? baseSystem.content
        : "";
  const promptText = prompt?.text || baseSystemText;
  const skillsText = skills && skills.length > 0 ? buildSkillsSystemPrompt(skills) : "";
  if (promptText || skillsText) {
    const systemText = [promptText, skillsText].filter(Boolean).join("\n\n");

    /**
     * Resolve system-prompt provider options for caching. Precedence, most
     * specific first and no deep merge: explicit `systemProviderOptions`, the
     * `cacheControl` sugar, the ones carried on a structured `system` message,
     * then whatever `chat.prompt.set()` stored.
     *
     * A structured `system` counts only when its own text is the one being
     * sent. When `chat.prompt.set()` supplied the text, its provider options
     * are the ones that describe it.
     */
    const baseSystemProviderOptions: ProviderMetadata | undefined =
      !prompt?.text && baseSystem && typeof baseSystem !== "string"
        ? (baseSystem.providerOptions as ProviderMetadata | undefined)
        : undefined;

    const systemProviderOptions: ProviderMetadata | undefined =
      options?.systemProviderOptions ??
      (options?.cacheControl
        ? ({ anthropic: { cacheControl: options.cacheControl } } as ProviderMetadata)
        : undefined) ??
      baseSystemProviderOptions ??
      locals.get(chatPromptProviderOptionsKey);

    // A bare string stays a bare string (the unchanged default). With provider
    // options, emit a structured `SystemModelMessage` so the provider can cache
    // the system block — `streamText`'s `system` accepts string | message.
    result.system = systemProviderOptions
      ? { role: "system", content: systemText, providerOptions: systemProviderOptions }
      : systemText;
  }

  /**
   * Append anything injected as system context, in whichever shape the installed
   * AI SDK accepts.
   *
   * `system` widened over time: on ai@5 it is `string` only, and from ai@6 it is
   * `string | SystemModelMessage | Array<SystemModelMessage>`. This package's peer
   * range still spans all three, so emitting an array unconditionally would break
   * v5 consumers — for whom a system-role injection used to work, since v5 accepted
   * a system message inside `messages` that v7 rejects.
   *
   * So: concatenate into one string when the base is a plain string, which every
   * version accepts and which loses nothing (separate blocks only matter for
   * per-block `providerOptions`). Use the array form only when the base is already
   * a structured message — that path requires v6+ regardless, because it is how
   * prompt caching marks the system block, and flattening it would silently throw
   * the cache away.
   *
   * Either way the injected text goes last: the base prompt keeps its position for
   * caching, and the addition reads as a later amendment. A changed prefix does
   * cost the first call its cache hit, on turns that actually injected.
   */
  /**
   * Consumed once per turn, not once per read, and moved out of the lane rather
   * than marked read in place.
   *
   * Per turn, because a `run()` that builds options twice (a cheap classifier
   * pass and then the answer) has to see the injection in both, and draining on
   * read hands it to whichever call ran first. Moved out, because blocks left in
   * the lane sit in front of anything injected during the same turn, and
   * clearing the lane on the next turn then destroys both. Outside a turn there
   * is no turn to scope the stash to, so the lane drains on read there.
   */
  const injectedInstructions = locals.get(chatInjectedInstructionsKey);
  const currentTurn = locals.get(chatTurnContextKey)?.turn;
  const consumedThisTurn =
    currentTurn === undefined ? undefined : locals.get(chatInstructionsConsumedKey);

  let injectedBlocks: SystemModelMessage[] = [];
  if (consumedThisTurn && consumedThisTurn.turn === currentTurn) {
    injectedBlocks = consumedThisTurn.blocks;
    // Anything injected since the stash was taken joins it, so an instruction
    // added after an action read the lane still reaches the real turn that
    // shares the action's turn number, rather than the one after.
    if (injectedInstructions && injectedInstructions.length > 0) {
      injectedBlocks.push(...injectedInstructions.splice(0));
    }
  } else if (injectedInstructions && injectedInstructions.length > 0) {
    injectedBlocks = injectedInstructions.splice(0);
    if (currentTurn !== undefined) {
      locals.set(chatInstructionsConsumedKey, { turn: currentTurn, blocks: injectedBlocks });
    }
  }

  if (injectedBlocks.length > 0) {
    const blocks = injectedBlocks;

    const injectedText = blocks
      .map((block) => (typeof block.content === "string" ? block.content : ""))
      .filter(Boolean)
      .join("\n\n");

    const base = result.system;

    if (base === undefined) {
      result.system = injectedText;
    } else if (typeof base === "string") {
      result.system = [base, injectedText].filter(Boolean).join("\n\n");
    } else {
      // Merged into the existing block rather than added as a second one. An array
      // of system blocks would keep the base block's cache entry, but ai@5 rejects
      // it outright ("Invalid prompt: system must be a string") while accepting a
      // single structured block, and this package's peer range still spans v5.
      // Choosing per version would mean resolving the installed version at runtime,
      // which is not something to build on: `import.meta.url` is illegal in this
      // package's CommonJS output, and a bundled task may have no resolvable `ai`
      // to read. One shape that works everywhere beats a cache hit.
      const baseBlock = base as SystemModelMessage;
      result.system = {
        ...baseBlock,
        content: [typeof baseBlock.content === "string" ? baseBlock.content : "", injectedText]
          .filter(Boolean)
          .join("\n\n"),
      };
    }
  }

  // Prompt-related options (only if chat.prompt.set() was called)
  if (prompt) {
    // Resolve model via registry if both are present
    if (options?.registry && prompt.model) {
      result.model = options.registry.languageModel(prompt.model);
    }

    // Spread config (temperature, maxTokens, etc.)
    if (prompt.config) {
      Object.assign(result, prompt.config);
    }

    // Add telemetry (forward additional metadata from caller)
    const telemetry = prompt.toAISDKTelemetry(options?.telemetry);
    Object.assign(result, telemetry);
  }

  const telemetry = (result.experimental_telemetry as Record<string, unknown> | undefined) ?? {
    isEnabled: true,
    metadata: { ...(options?.telemetry ?? {}) },
  };
  if (locals.get(chatTurnContextKey)?.recordUserMessage === false) {
    const { "prompt.input": _input, ...metadata } = (telemetry.metadata ?? {}) as Record<
      string,
      unknown
    >;
    result.experimental_telemetry = {
      ...telemetry,
      metadata,
      recordInputs: false,
      recordOutputs: false,
    };
  } else {
    result.experimental_telemetry = telemetry;
  }

  // Skills: merge auto-injected tools with any user-provided tools.
  // User tools override on name conflict (though we namespace ours).
  if (skills && skills.length > 0) {
    const skillTools = buildSkillTools(skills);
    result.tools = { ...skillTools, ...(options?.tools ?? {}) };
  } else if (options?.tools) {
    result.tools = options.tools;
  }

  // Auto-inject prepareStep for compaction, pending messages, and background context injection.
  // This runs regardless of whether a prompt is set — these features are independent.
  const taskCompaction = locals.get(chatAgentCompactionKey);
  const taskPendingMessages = locals.get(chatPendingMessagesKey);

  {
    result.prepareStep = async ({
      messages,
      steps,
      responseMessages,
    }: {
      messages: ModelMessage[];
      steps: CompactionStep[];
      responseMessages?: ModelMessage[];
    }) => {
      let resultMessages: ModelMessage[] | undefined;

      // 0. Mid-turn handover. The server asked this run to move to a newer
      // version; at least one step has finished, so the turn stops here and a
      // new run continues it from this step. This step's model call must never
      // start, so the promise is left pending: the run exits once the turn has
      // written its marker.
      if (await handOverAtStepBoundary(steps)) return new Promise<never>(() => {});

      // 1. Compaction
      if (taskCompaction) {
        const compactResult = await chatCompact(messages, steps, {
          responseMessages,
          shouldCompact: taskCompaction.shouldCompact,
          summarize: innerSummarize(taskCompaction, steps),
        });
        if (compactResult.type !== "skipped") {
          resultMessages = compactResult.messages;
        }
      }

      // 2. Pending message injection (steering)
      if (taskPendingMessages) {
        const { injected } = await drainSteeringQueue(
          taskPendingMessages,
          resultMessages ?? messages,
          steps
        );
        if (injected.length > 0) {
          resultMessages = [...(resultMessages ?? messages), ...injected];
        }
      }

      // 3. Background context injection
      const bgQueue = locals.get(chatBackgroundQueueKey);
      if (bgQueue && bgQueue.length > 0) {
        const injected = bgQueue.splice(0); // drain
        resultMessages = [...(resultMessages ?? messages), ...injected];
        markInjection(steps, [], injected, [], "background");
      }

      // 4. Parallel tool results in call order, the order the next turn's history
      // will list them in. See `withToolResultsInCallOrder`.
      const base = resultMessages ?? messages;
      // 5. Tool results as plain JSON, which AI SDK 7 before 7.0.101 checks on
      // every step. See `withJsonToolResults`.
      const prepared = await withJsonToolResults(withToolResultsInCallOrder(base));
      return resultMessages || prepared !== base ? { messages: prepared } : undefined;
    };
  }

  if (retain && typeof result.prepareStep === "function") {
    result.prepareStep = retainStepMessages(result.prepareStep as any);
  }

  /**
   * A steer that `pendingMessages.prepare` turns into a `system` message lands in
   * the model lane in that form, and so replays in every later turn's `messages`.
   * AI SDK 7 rejects a system message in `messages` unless this is set (its default
   * is `false`), so without it the step fails with an invalid-prompt error on the
   * turn that was steered and on every turn after it. Routing the note to
   * `instructions` for one step would not help the later turns, because the lane
   * is what the caller's own `streamText({ messages })` reads. A caller that wants
   * the strict behaviour passes `allowSystemInMessages: false` after the spread.
   * AI SDK 5 and 6 ignore the key and accept system messages already.
   */
  result.allowSystemInMessages = true;

  const channelDownload = locals.get(chatChannelDownloadKey);
  if (channelDownload) {
    result.experimental_download = channelAwareDownload(channelDownload);
  }
  return result;
}

/**
 * Options for `pipeChat`.
 */
export type PipeChatOptions = {
  /**
   * Override the stream key. Must match the `streamKey` on `TriggerChatTransport`.
   * @default "chat"
   */
  streamKey?: string;

  /** An AbortSignal to cancel the stream. */
  signal?: AbortSignal;

  /**
   * The target run ID to pipe to.
   * @default "self" (current run)
   */
  target?: string;

  /** Override the default span name for this operation. */
  spanName?: string;
};

/**
 * Options for customizing the `toUIMessageStream()` call used when piping
 * `streamText` results to the frontend.
 *
 * Set static defaults via `uiMessageStreamOptions` on `chat.agent()`, or
 * override per-turn via `chat.setUIMessageStreamOptions()`.
 *
 * `onFinish` is omitted because it is managed internally for response capture.
 * Use `streamText`'s `onFinish` for custom finish handling, or drop down to
 * raw task mode with `chat.pipe()` for full control.
 *
 * `originalMessages` is omitted because it is automatically set from the
 * accumulated conversation history, ensuring message IDs are reused across
 * turns (e.g. for tool approval continuations).
 *
 * `generateMessageId` can be set to control ID generation for response
 * messages (e.g. UUID-v7). If not set, the AI SDK's default `generateId` is used.
 */
export type ChatUIMessageStreamOptions<TUIM extends UIMessage = UIMessage> = Omit<
  UIMessageStreamOptions<TUIM>,
  "onFinish" | "originalMessages"
>;

/**
 * An object with a `toUIMessageStream()` method (e.g. `StreamTextResult` from `streamText()`).
 */
type UIMessageStreamable = {
  toUIMessageStream: (...args: any[]) => AsyncIterable<unknown> | ReadableStream<unknown>;
};

const actionTurnBrand = Symbol.for("trigger.dev/chat/actionTurn");

/**
 * The marker `onAction` returns to have a turn run on the history it just
 * edited. Produce it with {@link chat.turn}.
 */
export type ActionTurn = {
  readonly [actionTurnBrand]: true;
  /** A user message the turn answers, appended to the history after the action's edit. */
  readonly message?: string | UIMessage;
};

/**
 * Turn the current action into a turn.
 *
 * Return it from `onAction` after editing history. The action's own work is
 * finished first (the edit is applied and snapshotted), then a turn runs on the
 * result exactly as a message turn does: `onTurnStart`, `run()` with the edited
 * history, `onBeforeTurnComplete`, `onTurnComplete`, and the turn counter
 * advances. That gives the answer everything a turn has, the system prompt,
 * tools, steering, compaction, injected instructions and persistence, with no
 * action-specific handling.
 *
 * Pass `message` to have the turn answer a new user message, appended after the edit: a click on a
 * "Explain more" button becomes `chat.turn("Explain that in more detail.")`.
 *
 * @example
 * ```ts
 * onAction: async ({ action }) => {
 *   if (action.type === "regenerate") {
 *     chat.history.slice(0, -1);
 *     return chat.turn();
 *   }
 *   if (action.type === "ask") return chat.turn(action.question);
 *   if (action.type === "undo") chat.history.slice(0, -2); // no turn
 * },
 * ```
 */
function chatTurn(message?: string | UIMessage): ActionTurn {
  return (
    message === undefined ? { [actionTurnBrand]: true } : { [actionTurnBrand]: true, message }
  ) as ActionTurn;
}

function isActionTurn(value: unknown): value is ActionTurn {
  return typeof value === "object" && value !== null && (value as any)[actionTurnBrand] === true;
}

/**
 * Replace, in a model lane, the run of messages one UI message contributed.
 *
 * Used when a UI message is replaced in place (a tool-approval continuation
 * merging onto the trailing assistant, a captured response reusing an existing
 * id, a partial replacing an existing message). Reconverting the whole lane
 * from the UI lane would also replace a compaction summary with the full
 * transcript and drop the model forms `pendingMessages.prepare` produced.
 *
 * The replaced message is the trailing one, so its run is the lane's tail,
 * before any steer forms appended after it this turn (`tailAfter`). If the
 * tail does not match the old message's conversion, nothing is changed and
 * `false` is returned so the caller can fall back to a full reconversion.
 */
async function replaceModelRun(
  lane: ModelMessage[],
  oldUi: UIMessage,
  newUi: UIMessage,
  tailAfter: number,
  knownOldRun?: ModelMessage[],
  oldIsLastUiMessage = false
): Promise<boolean> {
  const oldRun = knownOldRun ?? (await toModelMessages([stripProviderMetadata(oldUi)]));
  const newRun = await toModelMessages([stripProviderMetadata(newUi)]);
  const end = lane.length - tailAfter;
  // A message that converts to nothing (a tool call awaiting approval on AI SDK 7,
  // or a pending one with no output yet, which `ignoreIncompleteToolCalls` drops)
  // locates no run in the lane. When it is the last UI message and the lane holds
  // none of its tool calls, it contributed nothing, so the new run goes in at the
  // tail. A message that is not the last one has later turns after its place, which
  // the tail is not. When the lane does hold one of its calls, such as a spliced
  // head-start partial, matching an empty slice would leave the old form behind and
  // the lane would carry the same tool call twice.
  if (oldRun.length === 0) {
    if (!oldIsLastUiMessage || end < 0 || end > lane.length) return false;
    const oldCallIds = new Set<string>();
    for (const part of oldUi.parts) {
      const id = (part as { toolCallId?: unknown }).toolCallId;
      if (typeof id === "string") oldCallIds.add(id);
    }
    // Tool-call, tool-result and approval parts of a lane message all carry `toolCallId`.
    const holdsOldCall = lane.some(
      (message) =>
        Array.isArray(message.content) &&
        message.content.some((part) =>
          oldCallIds.has((part as { toolCallId?: string }).toolCallId!)
        )
    );
    if (holdsOldCall) return false;
    lane.splice(end, 0, ...newRun);
    return true;
  }
  const start = end - oldRun.length;
  if (start < 0 || end > lane.length) return false;
  if (JSON.stringify(lane.slice(start, end)) !== JSON.stringify(oldRun)) return false;
  lane.splice(start, oldRun.length, ...newRun);
  return true;
}

function isUIMessageStreamable(value: unknown): value is UIMessageStreamable {
  return (
    typeof value === "object" &&
    value !== null &&
    "toUIMessageStream" in value &&
    typeof (value as any).toUIMessageStream === "function"
  );
}

const warnedHydrateMessagesDeprecated = new Set<string>();
function warnHydrateMessagesDeprecatedOnce(agentId: string) {
  if (warnedHydrateMessagesDeprecated.has(agentId)) return;
  warnedHydrateMessagesDeprecated.add(agentId);
  console.warn(
    `[chat.agent] \`hydrateMessages\` on "${agentId}" is deprecated. Give the agent a transcript ` +
      "storage instead: `save` receives every change to the conversation and `loadContext` " +
      "lets the application own the model's context, with crash recovery and durable " +
      "compaction that `hydrateMessages` never had."
  );
}

let warnedMissingOnAction = false;
function warnMissingOnActionOnce() {
  if (warnedMissingOnAction) return;
  warnedMissingOnAction = true;
  console.warn(
    "[chat.agent] Received an action but no `onAction` handler is configured. " +
      "The action is being ignored. Define `onAction` (and optionally `actionSchema`) on " +
      "your agent to handle it."
  );
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return typeof value === "object" && value !== null && Symbol.asyncIterator in value;
}

function readableStreamFromAsyncIterable(source: AsyncIterable<unknown>): ReadableStream<unknown> {
  const iterator = source[Symbol.asyncIterator]();
  return new ReadableStream<unknown>({
    async pull(controller) {
      const next = await iterator.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    async cancel(reason) {
      await iterator.return?.(reason);
    },
  });
}

function isReadableStream(value: unknown): value is ReadableStream<unknown> {
  return (
    typeof value === "object" && value !== null && typeof (value as any).getReader === "function"
  );
}

/**
 * Pipes a chat stream to the realtime stream, making it available to the
 * `TriggerChatTransport` on the frontend.
 *
 * Accepts:
 * - A `StreamTextResult` from `streamText()` (has `.toUIMessageStream()`)
 * - An `AsyncIterable` of `UIMessageChunk`s
 * - A `ReadableStream` of `UIMessageChunk`s
 *
 * Must be called from inside a Trigger.dev task's `run` function.
 *
 * @example
 * ```ts
 * import { task } from "@trigger.dev/sdk";
 * import { chat, type ChatTaskPayload } from "@trigger.dev/sdk/ai";
 * import { streamText, convertToModelMessages } from "ai";
 *
 * export const myChatTask = task({
 *   id: "my-chat-task",
 *   run: async (payload: ChatTaskPayload) => {
 *     const result = streamText({
 *       model: openai("gpt-4o"),
 *       messages: payload.messages,
 *     });
 *
 *     await chat.pipe(result);
 *   },
 * });
 * ```
 *
 * @example
 * ```ts
 * // Works from anywhere inside a task — even deep in your agent code
 * async function runAgentLoop(messages: CoreMessage[]) {
 *   const result = streamText({ model, messages });
 *   await chat.pipe(result);
 * }
 * ```
 */
async function pipeChat(
  source: UIMessageStreamable | AsyncIterable<unknown> | ReadableStream<unknown>,
  options?: PipeChatOptions,
  capture?: { originalMessages?: UIMessage[] }
): Promise<void> {
  locals.set(chatPipeCountKey, (locals.get(chatPipeCountKey) ?? 0) + 1);

  let stream: AsyncIterable<unknown> | ReadableStream<unknown>;

  if (isUIMessageStreamable(source)) {
    stream = source.toUIMessageStream();
  } else if (isAsyncIterable(source) || isReadableStream(source)) {
    stream = source;
  } else {
    throw new Error(
      "pipeChat: source must be a StreamTextResult (with .toUIMessageStream()), " +
        "an AsyncIterable, or a ReadableStream"
    );
  }

  const channelTap = locals.get(chatTurnChannelTapKey);
  if (channelTap) {
    stream = channelTap(
      isReadableStream(stream) ? stream : readableStreamFromAsyncIterable(stream)
    );
  }

  const pipeOptions: SessionPipeStreamOptions = {};
  if (options?.signal) {
    pipeOptions.signal = options.signal;
  }
  if (options?.spanName) {
    pipeOptions.spanName = options.spanName;
  }
  // `options.target` / `options.streamKey` are accepted for API parity
  // with the pre-migration run-scoped pipe but no longer have meaning —
  // sessions are the address (single stream per session, no sub-run
  // targeting). Sub-agents that need to write into a parent's chat now
  // open that session explicitly via `sessions.open(parentSessionId).out.pipe`.

  // The generic is typed for `UIMessageChunk`, but `pipeChat` also
  // accepts opaque UIMessageStreamable / raw iterables whose element
  // type we don't know at compile time. Cast — runtime behaviour is
  // identical (bytes go to session.out either way).
  if (capture) {
    const response = managedResponse();
    response.seed(capture.originalMessages);
    await response.pipe(
      stream as ReadableStream<UIMessageChunk> | AsyncIterable<UIMessageChunk>,
      options?.signal
    );
  } else {
    // Raw/manual pipes intentionally do not feed the managed capture. Never
    // leave injection events waiting for finish-step chunks it cannot see.
    managedResponse().useRawPipe();
    const { waitUntilComplete } = chatStream.pipe(
      stream as ReadableStream<UIMessageChunk> | AsyncIterable<UIMessageChunk>,
      pipeOptions
    );
    await waitUntilComplete();
  }
}

/**
 * Options for defining a chat task.
 *
 * Extends the standard `TaskOptions` but pre-types the payload as `ChatTaskPayload`
 * and overrides `run` to accept `ChatTaskRunPayload` (with abort signals).
 *
 * **Auto-piping:** If the `run` function returns a value with `.toUIMessageStream()`
 * (like a `StreamTextResult`), the stream is automatically piped to the frontend.
 *
 * **Single-run mode:** By default, the task uses input streams so that the
 * entire conversation lives inside one run. After each AI response, the task
 * emits a control chunk and suspends via `messagesInput.wait()`. The frontend
 * transport resumes the same run by sending the next message via input streams.
 */
/**
 * Event passed to the `onPreload` callback.
 */
export type PreloadEvent<TClientData = unknown> = {
  /** Task run context — same as `task({ run })` second-argument `ctx`. */
  ctx: TaskRunContext;
  /** The unique identifier for the chat session. */
  chatId: string;
  /** The Trigger.dev run ID for this conversation. */
  runId: string;
  /** A scoped access token for this chat run. */
  chatAccessToken: string;
  /** Custom data from the frontend. */
  clientData?: TClientData;
  /** Stream writer — write custom `UIMessageChunk` parts to the chat stream. Lazy: no overhead if unused. */
  writer: ChatWriter;
};

/**
 * Event passed to the `onBoot` callback.
 *
 * Fires once at the start of every run boot — for the initial first-message
 * run, for preloaded runs, AND for reactive continuation runs (post-cancel,
 * post-crash, post-`endRun`, `chat.requestUpgrade`, OOM-retry attempts).
 * Does NOT fire when the SAME run resumes from snapshot via the
 * idle-window suspend/resume path — use `onChatResume` for that.
 *
 * Use this for per-process setup that needs to run every time a fresh
 * worker picks up the chat: initialize `chat.local` state, open
 * per-process resources (DB connections, sandboxes, etc.), or
 * re-hydrate customer state from your DB on continuation.
 *
 * Ordering:
 *   - First message of a chat: `onBoot` → `onChatStart` → `onTurnStart` → `run()`
 *   - Preloaded run:           `onBoot` → `onPreload` → (wait) → `onChatStart` → ...
 *   - Continuation run:        `onBoot` → (wait for first message) → `onTurnStart` → `run()`
 *                              (`onChatStart` does NOT fire on continuation runs)
 */
export type BootEvent<TClientData = unknown> = {
  /** Task run context — same as `task({ run })` second-argument `ctx`. */
  ctx: TaskRunContext;
  /** The unique identifier for the chat session. */
  chatId: string;
  /** The Trigger.dev run ID for this run boot. */
  runId: string;
  /** A scoped access token for this chat run. Persist this for frontend reconnection. */
  chatAccessToken: string;
  /** Custom data from the frontend (passed via `metadata` on `sendMessage()` or the transport). */
  clientData: TClientData;
  /**
   * True when this run is a reactive continuation — the prior run died
   * (cancel / crash / `endRun` / `requestUpgrade` / OOM retry) and this
   * fresh worker is taking over the chat. Branch on this to re-load
   * customer-owned state from your DB.
   */
  continuation: boolean;
  /** Public id of the prior run when `continuation` is true. */
  previousRunId?: string;
  /** Whether this run was triggered as a preload. */
  preloaded: boolean;
};

/**
 * A tool call extracted from the partial assistant message of a dead run.
 * Surfaced on `RecoveryBootEvent.pendingToolCalls` so the customer can
 * decide how to repair the chain (synthesize a result, drop the partial,
 * etc.).
 */
export type RecoveryPendingToolCall = {
  /** The AI SDK tool call id. */
  toolCallId: string;
  /** The tool name (the `tool-${name}` suffix). */
  toolName: string;
  /** The input the model produced for the tool call. */
  input: unknown;
  /** The part index inside `partialAssistant.parts` for in-place edits. */
  partIndex: number;
};

/**
 * Event passed to the `onRecoveryBoot` callback.
 *
 * Fires once at boot when a continuation run inherits in-flight state from
 * a dead predecessor (cancel / crash / OOM / deploy eviction / graceful
 * `chat.requestUpgrade`). The runtime reads both `session.in` and
 * `session.out` past the last `turn-complete` cursor and surfaces the
 * recovered pieces here so the customer can shape the conversational
 * chain before the first turn fires.
 *
 * Does NOT fire when there's nothing to recover (clean continuation after
 * `chat.endRun()` with no buffered user messages, fresh chat, OOM retry
 * after a successful turn-complete with no in-flight tail).
 *
 * Fires regardless of who owns the model's context. With `hydrateMessages`
 * or a storage `loadContext`, the recovered tail reaches that hook in
 * `previousMessages` on the next turn.
 */
export type RecoveryBootEvent<TUIM extends UIMessage = UIMessage> = {
  /** Task run context — same as `task({ run })` second-argument `ctx`. */
  ctx: TaskRunContext;
  /** The unique identifier for the chat session. */
  chatId: string;
  /** The Trigger.dev run ID for this run boot. */
  runId: string;
  /** Public id of the prior run that died. */
  previousRunId: string;
  /**
   * Best-effort cause of the predecessor's death. Currently always
   * `"unknown"` — the run engine doesn't yet plumb the real reason
   * into the continuation payload. Future SDK versions will narrow
   * this. Don't branch behavior on it yet.
   */
  cause: "cancelled" | "crashed" | "unknown";
  /**
   * The conversation chain that was successfully persisted by the
   * predecessor's last `onTurnComplete`. Empty if the predecessor died
   * before turn 1 ever completed.
   */
  settledMessages: TUIM[];
  /**
   * User messages that arrived on `session.in` past the cursor — i.e.
   * the message(s) the predecessor was processing or had queued when
   * it died. The runtime's default re-dispatches each as a fresh turn
   * after the chain is restored, except when a `partialAssistant` is
   * present AND there are two or more of them: the first is then
   * spliced into the chain (as the question the partial was answering)
   * rather than dispatched. Return a different list via
   * `recoveredTurns` to skip / reorder / collapse them.
   */
  inFlightUsers: TUIM[];
  /**
   * The trailing assistant message the predecessor was streaming when
   * it died — the orphan whose `turn-complete` never fired. Undefined
   * if the predecessor died before any assistant output reached
   * `session.out` (cancel-before-first-token, snapshot-only path).
   */
  partialAssistant: TUIM | undefined;
  /**
   * Tool calls extracted from `partialAssistant.parts` that the model
   * had started but the tool runtime never resolved. Empty when
   * `partialAssistant` is undefined or carries no `input-available`
   * tool parts.
   */
  pendingToolCalls: RecoveryPendingToolCall[];
  /**
   * Lazy session.out writer — identical to the `writer` passed to
   * `onTurnStart` / `onTurnComplete` / `onChatStart`. Use this to emit
   * a recovery signal (e.g. a `data-chat-recovery` UIMessage chunk)
   * BEFORE the first recovered turn fires so the bridge can render a
   * "recovering..." banner. Lazy: no overhead if unused.
   */
  writer: ChatWriter;
};

/**
 * Return shape for the `onRecoveryBoot` callback. Every field is optional —
 * omit one to accept the default.
 */
export type RecoveryBootResult<TUIM extends UIMessage = UIMessage> = {
  /**
   * The chain the new run boots with. Replaces the default
   * (`settledMessages`). Use this to keep the partial assistant in
   * context, mutate its tool parts to inject synthesized results,
   * collapse history, etc.
   *
   * With `hydrateMessages` or a storage `loadContext`, this chain is what
   * the hook receives as `previousMessages` on the next turn; the hook's
   * return value is the chain the model sees.
   */
  chain?: TUIM[];
  /**
   * The user messages to re-dispatch as fresh turns after the chain is
   * restored. Default: `inFlightUsers.slice(1)` when a
   * `partialAssistant` is present and there are two or more in-flight
   * users (the first one is spliced into the chain instead), otherwise
   * `inFlightUsers` — including the single-user case, where the
   * interrupted user is re-dispatched and the orphan partial is
   * dropped. Return `[]` to suppress all of them; return a filtered /
   * reordered subset to skip specific ones.
   */
  recoveredTurns?: TUIM[];
  /**
   * Awaitable run AFTER the writer flushes and BEFORE the first
   * recovered turn fires. Use for blocking persistence (e.g. write the
   * partial assistant to your DB so a follow-up turn can reference
   * it). Errors bubble — wrap your own try/catch if you want to soft-
   * fail.
   */
  beforeBoot?: () => Promise<void>;
};

/**
 * Event passed to the `onChatStart` callback.
 *
 * Fires exactly once per chat, on the very first user message of the chat's
 * lifetime. Does NOT fire on continuation runs (post-`endRun`,
 * post-waitpoint-timeout, `chat.requestUpgrade`) or on OOM-retry attempts —
 * those are runs of an already-started chat.
 */
export type ChatStartEvent<TClientData = unknown> = {
  /** Task run context — same as `task({ run })` second-argument `ctx`. */
  ctx: TaskRunContext;
  /** The unique identifier for the chat session. */
  chatId: string;
  /**
   * The initial model-ready messages for this conversation. Typically just
   * the first user message (or empty if `chat.headStart` is in play and the
   * seed message is supplied elsewhere). Since this hook only fires for the
   * chat's very first message, there's no prior history to load here.
   */
  messages: ModelMessage[];
  /** Custom data from the frontend (passed via `metadata` on `sendMessage()` or the transport). */
  clientData: TClientData;
  /** The Trigger.dev run ID for this conversation. */
  runId: string;
  /** A scoped access token for this chat run. Persist this for frontend reconnection. */
  chatAccessToken: string;
  /**
   * @deprecated Always `false` — `onChatStart` no longer fires on continuation
   * runs. Kept for backward compatibility; remove your `continuation` checks
   * from `onChatStart` and rely on the contract (this hook fires exactly once
   * per chat, on the very first message).
   */
  continuation: boolean;
  /**
   * @deprecated Always `undefined` — `onChatStart` no longer fires on
   * continuation runs.
   */
  previousRunId?: string;
  /** Whether this run was preloaded before the first message. */
  preloaded: boolean;
  /** Stream writer — write custom `UIMessageChunk` parts to the chat stream. Lazy: no overhead if unused. */
  writer: ChatWriter;
};

/**
 * Event passed to the `hydrateMessages` callback.
 */
export type HydrateMessagesEvent<TClientData = unknown, TUIM extends UIMessage = UIMessage> = {
  /** The unique identifier for the chat session. */
  chatId: string;
  /** The turn number (0-indexed). */
  turn: number;
  /** The trigger type for this turn. */
  trigger: "submit-message" | "regenerate-message" | "action";
  /** Validated incoming UI messages from the wire payload (what the frontend sent). Empty for actions. */
  incomingMessages: TUIM[];
  /** The accumulated UI messages before this turn (empty on turn 0). */
  previousMessages: TUIM[];
  /** Parsed client data from the transport metadata. */
  clientData?: TClientData;
  /** Whether this run is continuing from a previous run. */
  continuation: boolean;
  /** The ID of the previous run (if continuation). */
  previousRunId?: string;
};

/**
 * Event passed to the `onValidateMessages` callback.
 */
export type ValidateMessagesEvent<TUIM extends UIMessage = UIMessage> = {
  /**
   * The incoming UI messages for this turn (after cleanup of aborted tool parts).
   *
   * For HITL continuations the assistant entry is slim — `state` + `output` /
   * `errorText` / `approval` only, no `input` or other parts. Don't pass the
   * full `messages` array to `validateUIMessages` from `ai`; filter to user
   * messages (or your own subset) first.
   */
  messages: TUIM[];
  /** The unique identifier for the chat session. */
  chatId: string;
  /** The turn number (0-indexed). */
  turn: number;
  /** Custom data from the frontend. */
  clientData?: unknown;
  /** The trigger type for this turn. */
  trigger: "submit-message" | "regenerate-message" | "preload" | "close";
};

/**
 * Event passed to the `onAction` callback.
 */
export type ActionEvent<
  TAction = unknown,
  TClientData = unknown,
  TUIM extends UIMessage = UIMessage,
> = {
  /** The parsed and validated action payload. */
  action: TAction;
  /** The unique identifier for the chat session. */
  chatId: string;
  /** The turn number (0-indexed). */
  turn: number;
  /** Parsed client data from the transport metadata. */
  clientData?: TClientData;
  /** The accumulated UI messages (after hydration, if set). */
  uiMessages: TUIM[];
  /** The accumulated model messages (after hydration, if set). */
  messages: ModelMessage[];
  /**
   * The click that sent a channel action (a `slackButton()` in Slack): the verified provider event,
   * with who clicked and the message the button was on. Absent for client and webhook actions.
   */
  channel?: ChannelActionSource;
};

/** Where a channel action came from: the connector and the verified event of the click. */
export type ChannelActionSource = {
  connectorId: string;
  provider: string;
  event: unknown;
  deliveryId: string;
};

/**
 * Event passed to the `onTurnStart` callback.
 */
export type TurnStartEvent<TClientData = unknown, TUIM extends UIMessage = UIMessage> = {
  /** Task run context — same as `task({ run })` second-argument `ctx`. */
  ctx: TaskRunContext;
  /** The unique identifier for the chat session. */
  chatId: string;
  /** The accumulated model-ready messages (all turns so far, including new user message). */
  messages: ModelMessage[];
  /** The accumulated UI messages (all turns so far, including new user message). */
  uiMessages: TUIM[];
  /** The turn number (0-indexed). */
  turn: number;
  /** The Trigger.dev run ID for this conversation. */
  runId: string;
  /** A scoped access token for this chat run. */
  chatAccessToken: string;
  /** Custom data from the frontend. */
  clientData?: TClientData;
  /** Whether this run is continuing an existing chat (previous run timed out or was cancelled). False for brand new chats. */
  continuation: boolean;
  /** The run ID of the previous run (only set when `continuation` is true). */
  previousRunId?: string;
  /** Whether this run was preloaded before the first message. */
  preloaded: boolean;
  /** Token usage from the previous turn. Undefined on turn 0. */
  previousTurnUsage?: LanguageModelUsage;
  /** Cumulative token usage across all completed turns so far. */
  totalUsage: LanguageModelUsage;
  /** Stream writer — write custom `UIMessageChunk` parts to the chat stream. Lazy: no overhead if unused. */
  writer: ChatWriter;
};

/**
 * Event passed to the `onTurnComplete` callback.
 */
export type TurnCompleteEvent<TClientData = unknown, TUIM extends UIMessage = UIMessage> = {
  /** Task run context — same as `task({ run })` second-argument `ctx`. */
  ctx: TaskRunContext;
  /** The unique identifier for the chat session. */
  chatId: string;
  /** The full accumulated conversation in model format (all turns so far). */
  messages: ModelMessage[];
  /**
   * The full accumulated conversation in UI format (all turns so far).
   * This is the format expected by `useChat` — store this for persistence.
   */
  uiMessages: TUIM[];
  /**
   * Model messages for this turn's user message(s) and complete assistant response,
   * including steps summarized during the turn. Same-ID approval and handover
   * continuations include the full replacement response, so these are not always
   * an append-only delta. Persist `messages` for future model context, or upsert
   * `newUIMessages` by ID for the visible conversation.
   */
  newMessages: ModelMessage[];
  /**
   * New or updated UI messages from this turn (user message(s) + assistant response).
   * Upsert by message ID: approval and handover continuations can replace an
   * existing assistant message.
   */
  newUIMessages: TUIM[];
  /** The assistant's response for this turn, with aborted parts cleaned up when `stopped` is true. Undefined if `pipeChat` was used manually. */
  responseMessage: TUIM | undefined;
  /**
   * The raw assistant response before abort cleanup. Includes incomplete tool parts
   * (`input-available`, `partial-call`) and streaming reasoning/text parts.
   * Use this if you need custom cleanup logic. Same as `responseMessage` when not stopped.
   */
  rawResponseMessage: TUIM | undefined;
  /** The turn number (0-indexed). */
  turn: number;
  /** The Trigger.dev run ID for this conversation. */
  runId: string;
  /** A fresh scoped access token for this chat run (renewed each turn). Persist this for frontend reconnection. */
  chatAccessToken: string;
  /** The last event ID from the stream writer. Use this with `resume: true` to avoid replaying events after refresh. */
  lastEventId?: string;
  /** Custom data from the frontend. */
  clientData?: TClientData;
  /** Whether the user stopped generation during this turn. */
  stopped: boolean;
  /** Whether this run is continuing an existing chat (previous run timed out or was cancelled). False for brand new chats. */
  continuation: boolean;
  /** The run ID of the previous run (only set when `continuation` is true). */
  previousRunId?: string;
  /** Whether this run was preloaded before the first message. */
  preloaded: boolean;
  /** Token usage for this turn. Undefined if usage couldn't be captured (e.g. manual pipeChat). */
  usage?: LanguageModelUsage;
  /** Cumulative token usage across all turns in this run (including this turn). */
  totalUsage: LanguageModelUsage;
  /**
   * Why the LLM stopped generating this turn:
   * - `"stop"` — model generated a stop sequence (normal completion)
   * - `"tool-calls"` — model stopped on one or more tool calls. If any tool
   *   has no `execute` function (e.g. an `ask_user` HITL tool), the turn is
   *   paused awaiting user input; inspect `responseMessage.parts` for tool
   *   parts in `input-available` state to distinguish.
   * - `"length"` — max tokens reached
   * - `"content-filter"` — content filter stopped the model
   * - `"error"` — model errored
   * - `"other"` — provider-specific reason
   *
   * Undefined if the underlying stream didn't provide a finish reason (e.g.
   * manual `pipeChat()` or an aborted stream).
   */
  finishReason?: FinishReason;
  /**
   * Set when the turn failed (the `run()` body or a lifecycle hook threw).
   * On an errored turn `responseMessage` is undefined or partial and
   * `finishReason` is `"error"`. Use this to mark the turn failed in your
   * persistence. Undefined on a successful turn.
   */
  error?: unknown;
};

/**
 * Event passed to the `onBeforeTurnComplete` callback.
 * Same as `TurnCompleteEvent` but includes a `writer` since the stream is still open.
 */
export type BeforeTurnCompleteEvent<
  TClientData = unknown,
  TUIM extends UIMessage = UIMessage,
> = TurnCompleteEvent<TClientData, TUIM> & {
  /** Stream writer — write custom `UIMessageChunk` parts to the chat stream. Lazy: no overhead if unused. */
  writer: ChatWriter;
};

/**
 * Discriminated event passed to the `onChatSuspend` callback.
 * Use `phase` to distinguish preload vs turn suspension.
 */
export type ChatSuspendEvent<TClientData = unknown, TUIM extends UIMessage = UIMessage> =
  | {
      /** Suspend is happening after onPreload, before the first message. */
      phase: "preload";
      /** Task run context. */
      ctx: TaskRunContext;
      /** The chat session ID. */
      chatId: string;
      /** The Trigger.dev run ID. */
      runId: string;
      /** Custom data from the frontend. */
      clientData?: TClientData;
    }
  | {
      /**
       * Suspend is happening on a continuation run that booted with no incoming
       * message (post-`endRun`, post-waitpoint-timeout, etc.) and is waiting
       * for the next session.in record before running any turn. Distinct from
       * `phase: "preload"` — the chat already started; `onPreload` has not
       * fired and will not fire on this run.
       */
      phase: "continuation";
      /** Task run context. */
      ctx: TaskRunContext;
      /** The chat session ID. */
      chatId: string;
      /** The Trigger.dev run ID. */
      runId: string;
      /** Custom data from the frontend. */
      clientData?: TClientData;
    }
  | {
      /** Suspend is happening after a completed turn, waiting for the next message. */
      phase: "turn";
      /** Task run context. */
      ctx: TaskRunContext;
      /** The chat session ID. */
      chatId: string;
      /** The Trigger.dev run ID. */
      runId: string;
      /** The turn number (0-indexed) that just completed. */
      turn: number;
      /** The accumulated model messages after the completed turn. */
      messages: ModelMessage[];
      /** The accumulated UI messages after the completed turn. */
      uiMessages: TUIM[];
      /** Custom data from the frontend. */
      clientData?: TClientData;
    };

/**
 * Discriminated event passed to the `onChatResume` callback.
 * Use `phase` to distinguish preload vs turn resumption.
 */
export type ChatResumeEvent<TClientData = unknown, TUIM extends UIMessage = UIMessage> =
  | {
      /** First message arrived after preload suspension. */
      phase: "preload";
      /** Task run context. */
      ctx: TaskRunContext;
      /** The chat session ID. */
      chatId: string;
      /** The Trigger.dev run ID. */
      runId: string;
      /** Custom data from the frontend. */
      clientData?: TClientData;
    }
  | {
      /**
       * First message arrived after continuation-wait suspension. Distinct
       * from `phase: "preload"` — the chat already started; this is a new
       * run picking up after a prior run ended (`endRun`, waitpoint timeout,
       * etc.).
       */
      phase: "continuation";
      /** Task run context. */
      ctx: TaskRunContext;
      /** The chat session ID. */
      chatId: string;
      /** The Trigger.dev run ID. */
      runId: string;
      /** Custom data from the frontend. */
      clientData?: TClientData;
    }
  | {
      /** Next message arrived after turn suspension. */
      phase: "turn";
      /** Task run context. */
      ctx: TaskRunContext;
      /** The chat session ID. */
      chatId: string;
      /** The Trigger.dev run ID. */
      runId: string;
      /** The turn number that was completed before suspension. */
      turn: number;
      /** The accumulated model messages (from before suspension). */
      messages: ModelMessage[];
      /** The accumulated UI messages (from before suspension). */
      uiMessages: TUIM[];
      /** Custom data from the frontend. */
      clientData?: TClientData;
    };

// ── Channels: a webhook that IS the chat frontend (Slack, etc.), delivered as a TURN not an action ──
// A connector registers an agent-scoped endpoint that delivers each verified event as a channel
// message; the run applies inbound() to the raw event to get the turn's message. The loop guard is the
// server-side `filter` (an ignored event never becomes a delivery), so inbound is a pure mapper.
// The reply round-trips (egress) in-run: outbound() maps the turn's reply to a channel message, send()
// posts/edits it. delivery "final" posts an ack at turn start then edits it to the answer at turn end.
export type ChannelMessageInput = string | UIMessage;

/**
 * What a connector's `inbound()` returns: the turn's message, optionally with who sent it on
 * the provider and the provider's own message id. Both land on the user message's `metadata`
 * (with `source: "channel"`, the connector id, the provider and the delivery id), so a
 * transcript storage can attribute and reconcile channel messages.
 */
export type ChannelInbound =
  | ChannelMessageInput
  | { message: ChannelMessageInput; externalUserId?: string; externalMessageId?: string };

/** The `metadata` the runtime stamps on a channel-delivered user message. */
export type ChannelMessageMetadata = {
  source: "channel";
  connectorId: string;
  provider: string;
  /** The delivery that carried the message (`whd_...`). */
  deliveryId: string;
  /** The provider's id for that delivery, the same across replays. */
  externalDeliveryId?: string;
  externalUserId?: string;
  externalMessageId?: string;
  /** True on a message the connector supplied from the surface's existing conversation via `seed()`. */
  seeded?: boolean;
};

/**
 * A prior message from the surface, returned by a connector's `seed()` when a session starts on a
 * conversation that already has history (a Slack thread the bot was summoned into). Becomes a
 * transcript message ahead of the triggering one, so the agent can answer with the context a human
 * reading the thread would have.
 */
export type ChannelSeedMessage = {
  role: "user" | "assistant";
  text: string;
  /** The provider's id for the message; used as the transcript message id suffix and kept in metadata. */
  externalMessageId?: string;
  externalUserId?: string;
};

export type ChannelSeedCtx<TEvent = unknown> = { event: TEvent; deliveryId: string };

/** A file a connector fetched for the model: its bytes, and the media type when the surface reports one. */
export type ChannelDownloadedFile = { data: Uint8Array; mediaType?: string };

/**
 * The channel a session answers into, once a channel turn has bound it. The connector's
 * `bind()` derives the handle from a verified event; later turns that did not start from a
 * channel delivery (a `chat.event` action that returns `chat.turn()`, a browser message on the
 * same session) egress through it.
 */
export type ChannelBinding<THandle = unknown> = TranscriptChannelBinding<THandle>;

// The channel message a provider posts. Framework requires `text`; providers extend (Slack adds blocks).
export type ChannelMessage = { text: string; [key: string]: unknown };

// What outbound() receives: enough to decide what (or whether, null) to post. For "stream", `text` is
// the accumulated text so far.
export type ChannelReply = {
  /**
   * The reply to post. On a final reply, the turn's last non-empty run of text, where tool calls
   * split the text into runs: usually the answer after the last tool call, without the notes the
   * model wrote before its tool calls. When nothing follows the last tool call, it is the text before
   * that call. A turn with no tools gives all its text. Use `message` for every part.
   */
  text: string;
  /**
   * The turn's response message, with every part. When the turn threw, there is no response message
   * and this holds only the error line as one text part; check `error` to tell the two apart.
   */
  message: UIMessage;
  final: boolean;
  stopped: boolean;
  error?: unknown;
  /**
   * True when the turn paused on a human decision: this text is what the agent wrote before calling
   * the tool, and the controls follow as their own message. A surface with a notion of "done" (Linear
   * sessions) should post it as progress rather than as the answer.
   */
  pending?: boolean;
};

export type ChannelSendCtx<TEvent = unknown, THandle = unknown> = {
  /** The verified event that started this turn. Absent on a bound turn that no channel delivery started. */
  event?: TEvent;
  /** The connector's posting handle from `bind()`, when the connector defines one. */
  handle?: THandle;
  /** The delivery that started this turn. Absent on a bound turn. */
  deliveryId?: string;
  previousRef?: string;
  mode: "final" | "stream";
  final: boolean;
  /** True when this turn was not started by a channel delivery and egresses through the session's binding. */
  bound: boolean;
};

export type ChannelAckCtx = {
  /**
   * True when this ack is being re-posted because the run is recovering an
   * interrupted turn after a crash/continuation. The prior run's message ref
   * is gone, so egress re-emits into the thread as a fresh message; a
   * connector can vary the placeholder text to read as a deliberate resume
   * ("picking this back up...") rather than a silent duplicate.
   */
  recovered: boolean;
};

/**
 * A tool call the turn paused on, awaiting a human decision (HITL). `renderInteraction` maps these to
 * the controls posted in the thread; the callback resolves one by `toolCallId`.
 */
export type ChannelPendingToolCall = { toolCallId: string; toolName: string; input?: unknown };

/**
 * A verified interaction callback resolved to a tool output. `onInteraction` returns this to resume the
 * paused run: the framework stitches `output` onto the pending tool part and continues. Name the call
 * by `toolCallId` when the surface can carry it (a Slack button value), or by `toolName` when it cannot
 * (a Linear option whose value the user sees); the most recent pending call of that tool is resolved.
 */
export type ChannelInteractionResolution =
  | { toolCallId: string; toolName?: string; output: unknown }
  | { toolName: string; toolCallId?: string; output: unknown };

/**
 * Context for `renderInteraction`: the event and delivery that started the turn, both absent on a
 * bound turn (a `chat.turn()` action or a browser message answering into the bound thread).
 */
export type ChannelInteractionCtx<TEvent = unknown> = { event?: TEvent; deliveryId?: string };

// A reaction to add (or remove) on the triggering message. `name` is a provider emoji id (e.g. "eyes").
export type ChannelReaction = { name: string; remove?: boolean };
export type ChannelReactCtx<TEvent = unknown> = { event: TEvent; deliveryId: string };

// A lifecycle reaction choice: one emoji name, an array (one picked at random per turn), or a resolver
// of the event returning either (null/undefined to skip). Names are provider emoji ids without colons.
export type ChannelReactionChoice<TEvent = unknown> =
  | string
  | string[]
  | ((
      event: TEvent
    ) => string | string[] | null | undefined | Promise<string | string[] | null | undefined>);

// Lifecycle reactions the run loop applies to the user's message around a turn (add working at start,
// swap to done at complete, error on failure). Any subset; requires the connector's `react`.
export type ChannelReactions<TEvent = unknown> = {
  working?: ChannelReactionChoice<TEvent>;
  done?: ChannelReactionChoice<TEvent>;
  error?: ChannelReactionChoice<TEvent>;
};

// Handed to run() for a channel-delivered turn (when the connector supports reactions), so the agent can
// react to the triggering message to signal meaning. Best-effort: a failed reaction never throws.
// A connector's `surface()` extends it with provider helpers (a Linear plan, a Slack status); cast to
// the connector's exported surface type to use them.
export type ChannelRunSurface<TExtra extends Record<string, unknown> = Record<string, unknown>> = {
  react: (name: string) => Promise<void>;
  unreact: (name: string) => Promise<void>;
} & TExtra;

/**
 * The turn a connector hook is running in: the verified event and delivery that started it (absent on
 * a bound turn), and the session's posting handle from `bind()` when the connector defines one.
 */
export type ChannelTurnCtx<TEvent = unknown, THandle = unknown> = {
  event?: TEvent;
  handle?: THandle;
  deliveryId?: string;
  /** True when no channel delivery started this turn and it egresses through the session's binding. */
  bound: boolean;
};

/**
 * What a connector's `onControl()` maps a verified event to. `stop` aborts the turn in flight through
 * the same per-turn stop signal the browser's stop button uses: the run's `stopSignal` fires,
 * `streamText` aborts, the partial reply posts with `stopped: true`, and the event itself is consumed
 * (it does not run as a turn).
 *
 * `whenIdle` decides what a stop does when no turn is in flight. `"message"` (the default) handles
 * the event as a normal inbound message, so the connector's `inbound()` should give it a sensible
 * reading. `"drop"` consumes it without a turn; if the session is paused on a human decision, the
 * pending tool calls are resolved as stopped (a later approval click finds nothing to resume) and
 * the connector's `cancelInteraction()` updates the controls.
 *
 * `at` is when the user asked to stop (epoch milliseconds). A stop older than the running turn's
 * start belongs to an earlier turn: it is consumed without aborting this one.
 */
export type ChannelControl = {
  kind: "stop";
  message?: string;
  whenIdle?: "message" | "drop";
  at?: number;
};

/**
 * What a connector's `progress()` hook observes while a turn streams: each tool call as its input is
 * complete, and each result or error as it lands. Text deltas are not reported (use `delivery: "stream"`).
 * `title` is the tool's display title (`tool({ title })`), when it declares one.
 */
export type ChannelProgressEvent =
  | { type: "tool-call"; toolCallId: string; toolName: string; title?: string; input: unknown }
  | { type: "tool-result"; toolCallId: string; toolName: string; title?: string; output: unknown }
  | {
      type: "tool-error";
      toolCallId: string;
      toolName: string;
      title?: string;
      errorText: string;
    };

/**
 * Where a channel session stands, reported to a connector's `lifecycle()` hook: `working` when a turn
 * starts (and again every 50 minutes while it runs), `waiting` when it pauses on a human decision,
 * `idle` when it ends for any reason (answered, empty, stopped or failed), and `closed` when the
 * conversation is closed with `chat.close()`. A worker suspending between messages reports nothing.
 */
export type ChannelLifecycleState = "working" | "waiting" | "idle" | "closed";

export type ChannelLifecycleCtx<TEvent = unknown, THandle = unknown> = ChannelTurnCtx<
  TEvent,
  THandle
> & {
  /** True on the session's first turn, when the surface creates its conversation. */
  firstTurn: boolean;
  /** The turn's user message text, when it has one (a title for the conversation). */
  prompt?: string;
  /** True on the periodic `working` re-send during a long turn. */
  refresh?: boolean;
};

/** How a turn's reply stream ended, handed to {@link ChannelReplyStream.end}. */
export type ChannelReplyStreamEnd = {
  /** The turn was stopped (the partial reply is all there is). */
  stopped: boolean;
  /** The turn paused on a human decision; the controls follow as their own message. */
  pending: boolean;
  /** The connector's error line (`errorMessage`) when the turn ended on a model or stream error. */
  errorText?: string;
};

/**
 * A connector's native streaming transport for one turn, from its `stream()` hook, used when the
 * connector's `delivery` is `"stream"`. The runtime feeds it the reply's text deltas as the model
 * writes them (in the model's markdown) and the turn's tool progress, then ends it exactly once.
 * `end()` resolves `delivered: true` when the reply reached the surface through the stream, so the
 * runtime does not post it again; `false` (nothing was streamed) falls back to `send()`.
 */
export type ChannelReplyStream = {
  text(delta: string): void;
  progress?(event: ChannelProgressEvent): void;
  end(outcome: ChannelReplyStreamEnd): Promise<{ delivered: boolean }>;
};

/**
 * What a connector's `stream()` hook receives: the turn, and `opened(ref)` to call once the surface
 * has created the stream message. The ref is saved with the session while the turn runs, so if the
 * worker dies mid-stream the next worker can end that stream with `endInterruptedStream()`.
 */
export type ChannelStreamCtx<TEvent = unknown, THandle = unknown> = ChannelTurnCtx<
  TEvent,
  THandle
> & {
  opened(ref: string): void;
};

/** A pending tool call a stop cancelled, with the `ref` of the controls message that showed it. */
export type ChannelCancelledToolCall = ChannelPendingToolCall & { ref?: string };

// Reserved for 2c: resolve a provider credential keyed by the incoming event's installation (team_id),
// not the connector (one connector serves many Slack workspaces). The in-run send() calls it at post time.
export type ResolveChannelToken<TEvent = unknown> = (event: TEvent) => Promise<string>;

declare const channelEventPhantom: unique symbol;

export interface ChannelConnector<TEvent = unknown, THandle = unknown> {
  id: string;
  /** The endpoint this connector subscribes to (`webhooks.endpoint.define` id). */
  endpointId: string;
  source: string; // the endpoint source's provider tag
  key: string; // compiled canonical key template
  filter?: string;
  // Gate session creation: a resolved key with no session is only started when the event matches this
  // filter (existing sessions always resume). Absent => every routed event can start one.
  startOn?: string;
  inbound: (event: TEvent) => ChannelInbound;
  /**
   * Derive the durable posting handle from a verified event (for Slack: team, channel, thread). When
   * set, a channel turn binds the session to this connector, and later turns on the session that no
   * channel delivery started (an action turn, a browser message) post their answer through `send`
   * with `ctx.handle` and no `ctx.event`. Return null to leave the binding unchanged.
   */
  bind?: (event: TEvent) => THandle | null;
  /**
   * Supply the surface's existing conversation when a session starts on it (the bot was summoned
   * into a thread that already has messages). Called once, on the first channel turn of a session
   * with no history, before the triggering message is added. Return the prior messages in order,
   * excluding the triggering one. Best effort: a throw is logged and the session starts empty.
   */
  seed?: (
    event: TEvent,
    ctx: ChannelSeedCtx<TEvent>
  ) => Promise<ChannelSeedMessage[]> | ChannelSeedMessage[];
  // Egress (optional; a channel can be inbound-only). Fires only when `send` is set.
  outbound?: (reply: ChannelReply) => ChannelMessage | null;
  ack?: (event: TEvent, ctx: ChannelAckCtx) => ChannelMessage | null; // placeholder posted at turn start ("final" mode)
  send?: (
    message: ChannelMessage,
    ctx: ChannelSendCtx<TEvent, THandle>
  ) => Promise<{ ref?: string }>;
  /** HITL: controls posted when a turn pauses on a human-decision tool (a tool with no `execute`). */
  renderInteraction?: (
    pending: ChannelPendingToolCall[],
    ctx: ChannelInteractionCtx<TEvent>
  ) => ChannelMessage | null;
  /**
   * HITL: map a verified callback event to a tool resolution. Non-null resumes the paused run; null
   * means treat the event as a normal inbound message (a new turn).
   */
  onInteraction?: (event: TEvent) => ChannelInteractionResolution | null;
  /**
   * HITL: finalize the posted controls once a decision is made (edit them away, show the outcome), so
   * the buttons can't be clicked again. Called with the same verified callback event when
   * `onInteraction` resolves, before the run resumes. Best-effort: a throw is logged and the run continues.
   */
  finalizeInteraction?: (
    event: TEvent,
    resolution: ChannelInteractionResolution
  ) => Promise<void> | void;
  /**
   * "final": the ack, then one post (or edit of the ack) when the turn ends. "stream": the connector's
   * `stream()` transport when it has one, otherwise debounced edits of the ack.
   */
  delivery: "final" | "stream";
  /**
   * Native streaming for `delivery: "stream"`: open a {@link ChannelReplyStream} for this turn. Called
   * once per turn that runs the model; return null to fall back to `send()` for this turn.
   */
  stream?: (ctx: ChannelStreamCtx<TEvent, THandle>) => ChannelReplyStream | null;
  /**
   * A worker booted on a session whose previous worker died with a reply stream open (the `ref` it
   * passed to `opened()`). End that stream so it does not look like the agent is still writing; the
   * recovered turn answers in a new one. Best effort: a throw is logged.
   */
  endInterruptedStream?: (
    ref: string,
    ctx: ChannelTurnCtx<TEvent, THandle>
  ) => Promise<void> | void;
  /**
   * Fetch a file URL from the surface for the model, for files only the surface's credentials can
   * read (a Slack `url_private`). The `streamText` given to `run()` calls it for every file URL in
   * the prompt; return null for a URL this connector does not own. Throw when an owned file cannot
   * be read: the turn replaces it with a short note and still runs. `handle` is the session's
   * binding to this connector, when it has one.
   */
  download?: (url: URL, ctx: { handle?: THandle }) => Promise<ChannelDownloadedFile | null>;
  /**
   * Acknowledge a message that arrives while a turn is running, as soon as it arrives: it is either
   * folded into the running turn (`pendingMessages`) or answered right after it, so the wording
   * should be true either way (`slack()` reacts with 👀, `linear()` posts a thought). Not called for
   * stops, interaction clicks or empty messages. Called without waiting; a throw is ignored.
   * `ctx.event` is the message's event.
   */
  received?: (ctx: ChannelTurnCtx<TEvent, THandle>) => Promise<void> | void;
  /**
   * Map a click on a control the agent posted (not a pending tool's control) to an action for the
   * agent's `onAction`, validated against `actionSchema` like a client action. Return null for
   * anything else. Returning `chat.turn()` from `onAction` answers into the session's thread.
   */
  toAction?: (event: TEvent) => unknown | null;
  /**
   * Mirror the session's state into the surface (a Slack agent session's status). See
   * {@link ChannelLifecycleState}. Calls are serialized in order; a throw is logged and never
   * affects the turn.
   */
  lifecycle?: (
    state: ChannelLifecycleState,
    ctx: ChannelLifecycleCtx<TEvent, THandle>
  ) => Promise<void> | void;
  /**
   * HITL: a stop (`whenIdle: "drop"`) arrived while the session was paused on these tool calls. They
   * are already resolved as stopped; update the controls so they no longer offer a decision.
   * Best effort: a throw is logged.
   */
  cancelInteraction?: (
    cancelled: ChannelCancelledToolCall[],
    ctx: ChannelTurnCtx<TEvent, THandle>
  ) => Promise<void> | void;
  // Add/remove a reaction on the triggering message. Powers lifecycle reactions + run()'s channel surface.
  react?: (reaction: ChannelReaction, ctx: ChannelReactCtx<TEvent>) => Promise<void>;
  reactions?: ChannelReactions<TEvent>;
  /**
   * What the channel shows when a turn fails, in place of the error text: a fixed line, or a
   * function of the failure that returns one. Defaults to {@link CHANNEL_TURN_ERROR_MESSAGE}. The
   * error itself is logged on the run, and `outbound()` still receives it as `reply.error`.
   */
  errorMessage?: ChannelErrorMessage<TEvent>;
  /**
   * Observe tool calls and results as the turn streams, to post progress into the surface (a Linear
   * `action` activity, a Slack status). Called in order, awaited one at a time, independent of
   * `delivery`. Best effort: a throw is logged and the turn continues.
   */
  progress?: (
    event: ChannelProgressEvent,
    ctx: ChannelTurnCtx<TEvent, THandle>
  ) => Promise<void> | void;
  /**
   * Provider helpers merged into the `channel` object handed to `run()` (alongside `react`/`unreact`),
   * such as a plan or a status setter. Built once per turn.
   */
  surface?: (ctx: ChannelTurnCtx<TEvent, THandle>) => Record<string, unknown>;
  /**
   * Map a verified event to a control instruction while a turn is running (a Stop in Linear, a
   * "stop" slash command in Slack). See {@link ChannelControl}. Return null for an ordinary message.
   */
  onControl?: (event: TEvent) => ChannelControl | null;
  readonly [channelEventPhantom]?: TEvent;
}
export type AnyChannelConnector = ChannelConnector<any, any>;

/** The AI SDK's default `toUIMessageStream` `onError`: the error's message, as the client sees it. */
function uiStreamErrorText(error: unknown): string {
  if (error == null) return "unknown error";
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return JSON.stringify(error);
}

/** The line a channel shows when a turn fails, unless the connector sets its own `errorMessage`. */
export const CHANNEL_TURN_ERROR_MESSAGE = "Something went wrong answering this. Try again.";

/** What an `errorMessage` function receives when a channel turn fails. */
export type ChannelErrorContext<TEvent = unknown> = {
  /** The failure: the model or stream error, or what the turn threw. */
  error: Error;
  /**
   * The answer in progress when the turn failed: its last run of text, after any tool calls (see
   * {@link ChannelReply.text}). Empty when it failed before answering.
   */
  partialText: string;
  /** The event that started the turn; undefined on a turn the channel did not start (an action turn, a browser message). */
  event: TEvent | undefined;
  /** The run the turn failed in, for a support reference. */
  runId: string | undefined;
  /** The session's chat id. */
  chatId: string;
  /** {@link CHANNEL_TURN_ERROR_MESSAGE}, to extend rather than replace. */
  defaultMessage: string;
};

/**
 * A channel's error line: a fixed string, or a function of the failure. A function that returns
 * nothing, or throws, falls back to {@link CHANNEL_TURN_ERROR_MESSAGE}.
 *
 * @example
 * ```ts
 * errorMessage: ({ error, runId }) =>
 *   error.name === "RateLimitError" ? "I'm a bit busy, try again in a minute." : `That failed (ref ${runId}).`,
 * ```
 */
export type ChannelErrorMessage<TEvent = unknown> =
  | string
  | ((
      ctx: ChannelErrorContext<TEvent>
    ) => string | null | undefined | Promise<string | null | undefined>);

async function channelTurnErrorMessage(
  connector: { errorMessage?: ChannelErrorMessage<any> } | undefined,
  ctx: Omit<ChannelErrorContext, "defaultMessage">
): Promise<string> {
  const option = connector?.errorMessage;
  if (typeof option !== "function") return option || CHANNEL_TURN_ERROR_MESSAGE;
  try {
    const line = await option({ ...ctx, defaultMessage: CHANNEL_TURN_ERROR_MESSAGE });
    if (line) return line;
  } catch (error) {
    logger.warn("chat.agent: channel errorMessage threw; posting the default line", { error });
  }
  return CHANNEL_TURN_ERROR_MESSAGE;
}

/**
 * A generic chat-frontend channel over any verified source. Unlike `slack()`, you supply the egress
 * `send` yourself (post/edit the reply back to your surface), so the whole round-trip is under your
 * control. Use for providers without a preset, or to test the channel round-trip end to end.
 */
export function chatChannelCustom<
  TEndpoint extends AnyWebhookEndpoint,
  const TKey extends string = string,
  const TFilter extends string = string,
  const TStartOn extends string = string,
  THandle = unknown,
>(options: {
  id: string;
  /** The endpoint this connector subscribes to. */
  endpoint: TEndpoint;
  /**
   * The session each delivery goes to, as a template: `{event.x}` reads the event, `{header.x}` a
   * header and `{webhook.x}` the endpoint, and `{a || b}` falls back to `b` when `a` is empty. e.g.
   * `"{webhook.externalRef}:{event.data.object.customer}"`.
   */
  key: ValidatedWebhookKey<NarrowWebhookEvent<InferWebhookEndpointEvent<TEndpoint>, TFilter>, TKey>;
  inbound: (
    event: NarrowWebhookEvent<InferWebhookEndpointEvent<TEndpoint>, TFilter>
  ) => ChannelInbound;
  bind?: (
    event: NarrowWebhookEvent<InferWebhookEndpointEvent<TEndpoint>, TFilter>
  ) => THandle | null;
  seed?: (
    event: NarrowWebhookEvent<InferWebhookEndpointEvent<TEndpoint>, TFilter>,
    ctx: ChannelSeedCtx<NarrowWebhookEvent<InferWebhookEndpointEvent<TEndpoint>, TFilter>>
  ) => Promise<ChannelSeedMessage[]> | ChannelSeedMessage[];
  outbound?: (reply: ChannelReply) => ChannelMessage | null;
  ack?: (
    event: NarrowWebhookEvent<InferWebhookEndpointEvent<TEndpoint>, TFilter>,
    ctx: ChannelAckCtx
  ) => ChannelMessage | null;
  send?: (
    message: ChannelMessage,
    ctx: ChannelSendCtx<NarrowWebhookEvent<InferWebhookEndpointEvent<TEndpoint>, TFilter>, THandle>
  ) => Promise<{ ref?: string }>;
  renderInteraction?: (
    pending: ChannelPendingToolCall[],
    ctx: ChannelInteractionCtx<NarrowWebhookEvent<InferWebhookEndpointEvent<TEndpoint>, TFilter>>
  ) => ChannelMessage | null;
  onInteraction?: (
    event: NarrowWebhookEvent<InferWebhookEndpointEvent<TEndpoint>, TFilter>
  ) => ChannelInteractionResolution | null;
  finalizeInteraction?: (
    event: NarrowWebhookEvent<InferWebhookEndpointEvent<TEndpoint>, TFilter>,
    resolution: ChannelInteractionResolution
  ) => Promise<void> | void;
  react?: (
    reaction: ChannelReaction,
    ctx: ChannelReactCtx<NarrowWebhookEvent<InferWebhookEndpointEvent<TEndpoint>, TFilter>>
  ) => Promise<void>;
  reactions?: ChannelReactions<NarrowWebhookEvent<InferWebhookEndpointEvent<TEndpoint>, TFilter>>;
  progress?: (
    event: ChannelProgressEvent,
    ctx: ChannelTurnCtx<NarrowWebhookEvent<InferWebhookEndpointEvent<TEndpoint>, TFilter>, THandle>
  ) => Promise<void> | void;
  surface?: (
    ctx: ChannelTurnCtx<NarrowWebhookEvent<InferWebhookEndpointEvent<TEndpoint>, TFilter>, THandle>
  ) => Record<string, unknown>;
  onControl?: (
    event: NarrowWebhookEvent<InferWebhookEndpointEvent<TEndpoint>, TFilter>
  ) => ChannelControl | null;
  stream?: (
    ctx: ChannelStreamCtx<
      NarrowWebhookEvent<InferWebhookEndpointEvent<TEndpoint>, TFilter>,
      THandle
    >
  ) => ChannelReplyStream | null;
  endInterruptedStream?: (
    ref: string,
    ctx: ChannelTurnCtx<NarrowWebhookEvent<InferWebhookEndpointEvent<TEndpoint>, TFilter>, THandle>
  ) => Promise<void> | void;
  download?: (url: URL, ctx: { handle?: THandle }) => Promise<ChannelDownloadedFile | null>;
  received?: (
    ctx: ChannelTurnCtx<InferWebhookEndpointEvent<TEndpoint>, THandle>
  ) => Promise<void> | void;
  toAction?: (event: InferWebhookEndpointEvent<TEndpoint>) => unknown | null;
  lifecycle?: (
    state: ChannelLifecycleState,
    ctx: ChannelLifecycleCtx<
      NarrowWebhookEvent<InferWebhookEndpointEvent<TEndpoint>, TFilter>,
      THandle
    >
  ) => Promise<void> | void;
  cancelInteraction?: (
    cancelled: ChannelCancelledToolCall[],
    ctx: ChannelTurnCtx<NarrowWebhookEvent<InferWebhookEndpointEvent<TEndpoint>, TFilter>, THandle>
  ) => Promise<void> | void;
  filter?: ValidateWebhookFilter<InferWebhookEndpointEvent<TEndpoint>, TFilter>;
  // Only start a new session when the event matches this filter (existing sessions always resume).
  startOn?: ValidateWebhookFilter<InferWebhookEndpointEvent<TEndpoint>, TStartOn>;
  delivery?: "final" | "stream";
  /** What the channel shows when a turn fails: a line, or a function of the failure. Defaults to {@link CHANNEL_TURN_ERROR_MESSAGE}. */
  errorMessage?: ChannelErrorMessage<
    NarrowWebhookEvent<InferWebhookEndpointEvent<TEndpoint>, TFilter>
  >;
}): ChannelConnector<NarrowWebhookEvent<InferWebhookEndpointEvent<TEndpoint>, TFilter>, THandle> {
  const {
    id,
    endpoint,
    key,
    inbound,
    bind,
    seed,
    outbound,
    ack,
    send,
    renderInteraction,
    onInteraction,
    finalizeInteraction,
    react,
    reactions,
    progress,
    surface,
    onControl,
    stream,
    endInterruptedStream,
    download,
    received,
    toAction,
    lifecycle,
    cancelInteraction,
    filter,
    startOn,
    delivery,
    errorMessage,
  } = options;
  if (!endpoint?.id) {
    throw new Error(
      `chat.channels.custom("${id}"): an endpoint is required. Declare one with webhooks.endpoint.define() and pass it as { endpoint }.`
    );
  }
  resourceCatalog.registerDeclaredSessionWebhook(id);
  return {
    id,
    endpointId: endpoint.id,
    source: endpoint.source,
    key: normalizeKeyString(key as string),
    filter,
    startOn,
    inbound,
    bind,
    seed,
    outbound,
    ack,
    send,
    renderInteraction,
    onInteraction,
    finalizeInteraction,
    react,
    reactions,
    progress,
    surface,
    onControl,
    stream,
    endInterruptedStream,
    download,
    received,
    toAction,
    lifecycle,
    cancelInteraction,
    delivery: delivery ?? "final",
    errorMessage,
  } as ChannelConnector<NarrowWebhookEvent<InferWebhookEndpointEvent<TEndpoint>, TFilter>, THandle>;
}

const chatChannels = {
  /** A generic chat-frontend channel over any source, with your own egress. See {@link chatChannelCustom}. */
  custom: chatChannelCustom,
};

// Prior surface messages from a connector's seed(), as transcript messages stamped with provenance.
function channelSeedMessages(
  seed: ChannelSeedMessage[],
  provenance: Omit<ChannelMessageMetadata, "externalUserId" | "externalMessageId" | "seeded">
): UIMessage[] {
  return seed
    .filter((m) => m && typeof m.text === "string" && m.text.length > 0)
    .map((m, index) => {
      const meta: ChannelMessageMetadata = {
        ...provenance,
        seeded: true,
        ...(m.externalUserId ? { externalUserId: m.externalUserId } : {}),
        ...(m.externalMessageId ? { externalMessageId: m.externalMessageId } : {}),
      };
      return {
        id: `seed-${m.externalMessageId ?? `${provenance.deliveryId}-${index}`}`,
        role: m.role === "assistant" ? "assistant" : "user",
        parts: [{ type: "text", text: m.text }],
        metadata: meta,
      } as UIMessage;
    });
}

// Turn a channel connector's inbound() result into the turn's user UIMessage, stamped with where
// it came from so a transcript storage can attribute it (see ChannelMessageMetadata).
/**
 * True when a connector's `inbound()` result carries nothing to answer: blank text and no file or
 * data parts. A button click from another app on a shared endpoint maps to one.
 */
function isEmptyChannelInbound(input: ChannelInbound): boolean {
  const message =
    input !== null && typeof input === "object" && "message" in input && !("role" in input)
      ? input.message
      : (input as ChannelMessageInput);
  if (typeof message === "string") return message.trim() === "";
  return (message.parts ?? []).every(
    (part) => part.type === "text" && (part as { text?: string }).text?.trim() === ""
  );
}

/** Bytes held for a run's channel file downloads before the oldest are dropped and fetched again. */
const CHANNEL_DOWNLOAD_CACHE_BYTES = 64 * 1024 * 1024;

/**
 * One downloader for a run's connectors that define `download`: asks each in turn (the ones bound to
 * the session first, the next one after a failure) and caches what they return by URL, so a file in
 * the history is fetched once per run rather than per step.
 */
function makeChannelDownloader(
  connectors: readonly ChannelConnector<any, any>[],
  handleFor: (connectorId: string) => unknown
): ChannelFileDownloader | undefined {
  const downloaders = connectors.filter((c) => typeof c.download === "function");
  if (downloaders.length === 0) return undefined;
  const cache = new Map<string, Promise<ChannelDownloadedFile | null>>();
  const sizes = new Map<string, number>();
  let cachedBytes = 0;
  const evict = () => {
    for (const key of cache.keys()) {
      if (cachedBytes <= CHANNEL_DOWNLOAD_CACHE_BYTES) return;
      cachedBytes -= sizes.get(key) ?? 0;
      sizes.delete(key);
      cache.delete(key);
    }
  };
  const fetchOwned = async (url: URL) => {
    const candidates = downloaders.map((connector) => ({
      connector,
      handle: handleFor(connector.id),
    }));
    const ordered = [
      ...candidates.filter((c) => c.handle !== undefined),
      ...candidates.filter((c) => c.handle === undefined),
    ];
    let failure: { error: unknown } | undefined;
    for (const { connector, handle } of ordered) {
      try {
        const file = await connector.download!(url, { handle });
        if (file) return file;
      } catch (error) {
        failure ??= { error };
      }
    }
    if (failure) throw failure.error;
    return null;
  };
  return (url) => {
    if (isInlineDataUrl(url)) return Promise.resolve(null);
    const key = url.href;
    const cached = cache.get(key);
    if (cached) return cached;
    const pending = fetchOwned(url).then(
      (file) => {
        if (file && cache.get(key) === pending) {
          sizes.set(key, file.data.byteLength);
          cachedBytes += file.data.byteLength;
          evict();
        }
        return file;
      },
      (error) => {
        if (cache.get(key) === pending) cache.delete(key);
        throw error;
      }
    );
    cache.set(key, pending);
    return pending;
  };
}

function fileUrlOf(part: unknown): URL | undefined {
  const p = part as { type?: string; data?: unknown; image?: unknown };
  let raw = p?.type === "file" ? p.data : p?.type === "image" ? p.image : undefined;
  // AI SDK 7 tags the data (`{ type: "url", url }`); AI SDK 6 puts a URL or string there directly.
  if (raw && typeof raw === "object" && !(raw instanceof URL)) {
    const tagged = raw as { type?: unknown; url?: unknown };
    raw = tagged.type === "url" ? tagged.url : undefined;
  }
  let url: URL;
  if (raw instanceof URL) {
    url = raw;
  } else if (typeof raw === "string" && /^https?:\/\//i.test(raw)) {
    try {
      url = new URL(raw);
    } catch {
      return undefined;
    }
  } else {
    return undefined;
  }
  return isInlineDataUrl(url) ? undefined : url;
}

/** An inline `data:` upload carries its bytes in the URL, so it is never handed to a connector, cached or logged. */
function isInlineDataUrl(url: URL): boolean {
  return url.protocol === "data:";
}

/**
 * Fetch the channel-owned files in the messages a turn hands to `run()`, so the model call reads
 * them from the cache. A file a connector owns but cannot read becomes a text note in this turn's
 * copy of the messages, and the turn still runs. The transcript keeps the URL.
 */
async function resolveChannelFiles(
  messages: ModelMessage[],
  download: ChannelFileDownloader
): Promise<ModelMessage[]> {
  const failed = new Set<string>();
  const mediaTypes = new Map<string, string>();
  const urls = new Map<string, URL>();
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      const url = fileUrlOf(part);
      if (url) urls.set(url.href, url);
    }
  }
  await Promise.all(
    [...urls.values()].map(async (url) => {
      try {
        const file = await download(url);
        if (file?.mediaType) mediaTypes.set(url.href, file.mediaType);
      } catch (error) {
        failed.add(url.href);
        logger.warn("chat.agent: a channel file could not be downloaded; the model gets a note", {
          url: url.origin + url.pathname,
          error,
        });
      }
    })
  );
  const isWildcard = (part: unknown) => {
    const mediaType = (part as { type?: string; mediaType?: string }).mediaType;
    return (part as { type?: string }).type === "file" && !!mediaType && mediaType.endsWith("/*");
  };
  return messages.map((message) => {
    if (!Array.isArray(message.content)) return message;
    let changed = false;
    const content = message.content.map((part) => {
      const url = fileUrlOf(part);
      if (!url) return part;
      if (failed.has(url.href)) {
        changed = true;
        const name = (part as { filename?: string }).filename;
        return {
          type: "text" as const,
          text: `[Attached file${name ? ` "${name}"` : ""} could not be loaded]`,
        };
      }
      const downloaded = mediaTypes.get(url.href);
      if (downloaded && isWildcard(part)) {
        changed = true;
        return { ...part, mediaType: downloaded };
      }
      return part;
    });
    return changed ? ({ ...message, content } as ModelMessage) : message;
  });
}

type ModelDownloadRequest = { url: URL; isUrlSupportedByModel: boolean };
type ModelDownloadResult = { data: Uint8Array; mediaType: string | undefined } | null;
type ModelDownloadFunction = (
  requests: ModelDownloadRequest[]
) => PromiseLike<ModelDownloadResult[]>;

/**
 * The AI SDK `experimental_download` for a turn: channel-owned URLs come from the connectors, and
 * every other URL goes to `fallback`, or to the AI SDK's default behaviour (left for a model that
 * reads the URL itself, fetched from a public host otherwise). An inline `data:` URL is neither: it
 * is left to the AI SDK to decode, and reaches no connector, fallback or fetch.
 */
function channelAwareDownload(
  download: ChannelFileDownloader,
  fallback?: ModelDownloadFunction
): ModelDownloadFunction {
  return async (requests) => {
    const results: ModelDownloadResult[] = await Promise.all(
      requests.map(async (request) => {
        const file = await download(request.url);
        return file ? { data: file.data, mediaType: file.mediaType } : null;
      })
    );
    // An inline `data:` file is left to the AI SDK, which decodes it itself: it is no connector's
    // file, and `fetchPublicFile` would refuse it with the whole upload in the error message.
    const misses = requests.flatMap((request, i) =>
      results[i] || request.url.protocol === "data:" ? [] : [i]
    );
    if (misses.length === 0) return results;
    const rest = fallback
      ? await fallback(misses.map((i) => requests[i]!))
      : await Promise.all(
          misses.map((i) =>
            requests[i]!.isUrlSupportedByModel ? null : fetchPublicFile(requests[i]!.url)
          )
        );
    misses.forEach((i, n) => {
      results[i] = rest[n] ?? null;
    });
    return results;
  };
}

/** The action a channel click maps to through its connector's `toAction()`, if it maps to one. */
function channelClickAction(
  connectors: readonly ChannelConnector<any, any>[] | undefined,
  wire: unknown
): unknown {
  const channelEvent = wire as { connectorId?: string; event?: unknown } | undefined;
  if (!channelEvent?.connectorId) return undefined;
  const connector = connectors?.find((c) => c.id === channelEvent.connectorId);
  if (!connector?.toAction) return undefined;
  try {
    return connector.toAction(channelEvent.event) ?? undefined;
  } catch (error) {
    logger.warn("chat.agent: channel toAction() threw; handling the delivery as a message", {
      error,
    });
    return undefined;
  }
}

type SteerableChannelEvent = {
  connectorId: string;
  event: unknown;
  deliveryId: string;
  externalDeliveryId?: string;
};

/**
 * A channel delivery that arrived during a turn, as a message `pendingMessages` can steer into it:
 * the connector's `inbound()` with channel provenance. Undefined for what must not be steered (a
 * stop or other control, an interaction such as an approval click, an empty message, a connector
 * this agent does not list), which stays queued as its own turn.
 */
function channelSteeringMessage(
  connectors: readonly ChannelConnector<any, any>[] | undefined,
  wire: SteerableChannelEvent,
  messageId: string | undefined
): { message: UIMessage } | undefined {
  const connector = connectors?.find((c) => c.id === wire.connectorId);
  if (!connector) return undefined;
  try {
    if (connector.onControl?.(wire.event)) return undefined;
    if (connector.onInteraction?.(wire.event)) return undefined;
    if (connector.toAction?.(wire.event) != null) return undefined;
    const inbound = connector.inbound(wire.event);
    if (isEmptyChannelInbound(inbound)) return undefined;
    const message = channelUserMessage(inbound, messageId ?? wire.deliveryId, {
      source: "channel",
      connectorId: connector.id,
      provider: connector.source,
      deliveryId: wire.deliveryId,
      ...(wire.externalDeliveryId ? { externalDeliveryId: wire.externalDeliveryId } : {}),
    });
    return { message };
  } catch (error) {
    logger.warn(
      "chat.agent: a channel message could not be offered for steering; it runs as its own turn",
      {
        error,
      }
    );
    return undefined;
  }
}

/**
 * Call the connector's `received` for a message that arrived mid-turn, unless it is not a message
 * to answer (an interaction click, an action click, an empty message). Fire and forget.
 */
function acknowledgeChannelMessage(
  connector: ChannelConnector<any, any>,
  wire: SteerableChannelEvent,
  handle: unknown
): void {
  if (!connector.received) return;
  try {
    if (connector.onInteraction?.(wire.event)) return;
    if (connector.toAction?.(wire.event) != null) return;
    if (isEmptyChannelInbound(connector.inbound(wire.event))) return;
    void Promise.resolve(
      connector.received({
        event: wire.event,
        deliveryId: wire.deliveryId,
        handle,
        bound: false,
      })
    ).catch(() => {});
  } catch {
    return;
  }
}

function channelUserMessage(
  input: ChannelInbound,
  messageId: string,
  provenance: Omit<ChannelMessageMetadata, "externalUserId" | "externalMessageId">
): UIMessage {
  const wrapped =
    input !== null && typeof input === "object" && "message" in input && !("role" in input);
  const message = (
    wrapped ? (input as { message: ChannelMessageInput }).message : input
  ) as ChannelMessageInput;
  const extra = wrapped
    ? (input as { externalUserId?: string; externalMessageId?: string })
    : ({} as { externalUserId?: string; externalMessageId?: string });
  const meta: ChannelMessageMetadata = {
    ...provenance,
    ...(extra.externalUserId ? { externalUserId: extra.externalUserId } : {}),
    ...(extra.externalMessageId ? { externalMessageId: extra.externalMessageId } : {}),
  };
  const base: UIMessage =
    typeof message === "string"
      ? ({ id: messageId, role: "user", parts: [{ type: "text", text: message }] } as UIMessage)
      : message.id
        ? message
        : { ...message, id: messageId };
  const existing = (base as { metadata?: unknown }).metadata;
  return {
    ...base,
    metadata: { ...(existing && typeof existing === "object" ? existing : {}), ...meta },
  } as UIMessage;
}

/**
 * A channel reply's text: the last run of text, where tool calls split the turn's text into runs.
 * Notes the model wrote before a tool call ("let me look that up", the HITL "I'll need approval
 * first") are dropped and only the answer after the last tool is posted. A turn paused on a pending
 * tool gives the text written just before it. When nothing follows the last tool call, the last
 * non-empty run is posted, so a note written before that call can be the reply. Falls back to all
 * text when no run has any.
 * `segments` is the turn in order: a string for text, `null` for a tool boundary.
 */
function lastTextRun(segments: Iterable<string | null>): string {
  const runs: string[] = [""];
  for (const segment of segments) {
    if (segment === null) runs.push("");
    else runs[runs.length - 1] += segment;
  }
  for (let i = runs.length - 1; i >= 0; i--) {
    if (runs[i]!.trim().length > 0) return runs[i]!;
  }
  return runs.join("");
}

/** {@link lastTextRun} over a message's parts. */
function channelReplyText(message: UIMessage): string {
  return lastTextRun(
    ((message.parts ?? []) as Array<{ type?: unknown; text?: unknown }>).map((p) => {
      const t = p?.type;
      if (t === "text") return String(p.text);
      return typeof t === "string" && (t.startsWith("tool-") || t === "dynamic-tool") ? null : "";
    })
  );
}

/**
 * {@link lastTextRun} over a turn's streamed chunks: text deltas, split where a tool call first
 * appears. Later chunks for a call already seen (its input, approval or result) are not a split: a
 * tool result can arrive between two deltas of the same answer.
 */
function channelTurnReplyText(chunks: UIMessageChunk[]): string {
  const seenCalls = new Set<string>();
  return lastTextRun(
    chunks.map((chunk) => {
      const c = chunk as { type?: string; delta?: unknown; toolCallId?: unknown };
      if (c.type === "text-delta" && typeof c.delta === "string") return c.delta;
      if (typeof c.type !== "string" || !c.type.startsWith("tool-")) return "";
      if (typeof c.toolCallId !== "string") return null;
      if (seenCalls.has(c.toolCallId)) return "";
      seenCalls.add(c.toolCallId);
      return null;
    })
  );
}

/**
 * Tries at a turn's final channel reply before it is given up on and the turn shows the error
 * reaction. Only an edit of the ack placeholder is retried: a failed post may still have landed, so
 * a post is tried once.
 */
const CHANNEL_FINAL_SEND_ATTEMPTS = 3;

/** Tool parts of a UIMessage awaiting a human answer (`input-available`), for `renderInteraction`. */
function pendingToolCallsInMessage(message: UIMessage): ChannelPendingToolCall[] {
  const out: ChannelPendingToolCall[] = [];
  for (const part of (message.parts ?? []) as any[]) {
    if (!part || typeof part !== "object") continue;
    const type = part.type;
    const isTool =
      typeof type === "string" && (type.startsWith("tool-") || type === "dynamic-tool");
    if (!isTool || part.state !== "input-available") continue;
    const toolName =
      type === "dynamic-tool" ? String(part.toolName ?? "") : String(type).slice("tool-".length);
    if (typeof part.toolCallId === "string")
      out.push({ toolCallId: part.toolCallId, toolName, input: part.input });
  }
  return out;
}

/**
 * Fill in `toolCallId` on a resolution that names the tool instead: the most recent assistant part of
 * that tool still awaiting input. Returns the resolution unchanged when it already has an id, and
 * undefined when no pending call of that tool exists.
 */
function resolveInteractionToolCallId(
  resolution: ChannelInteractionResolution,
  messages: UIMessage[]
): (ChannelInteractionResolution & { toolCallId: string }) | undefined {
  if (resolution.toolCallId) {
    return resolution as ChannelInteractionResolution & { toolCallId: string };
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role !== "assistant") continue;
    for (const call of pendingToolCallsInMessage(message).reverse()) {
      if (call.toolName === resolution.toolName) {
        return { ...resolution, toolCallId: call.toolCallId };
      }
    }
  }
  return undefined;
}

/**
 * Build the slim assistant message the HITL resume path expects (mirrors `slimSubmitMessageForWire`):
 * the pending tool part matched by `toolCallId` across `messages`, advanced to `output-available` with
 * the interaction's output. Returns undefined when no pending part matches (a stale/duplicate callback).
 */
function buildInteractionResolutionMessage(
  resolution: ChannelInteractionResolution & { toolCallId: string },
  messages: UIMessage[],
  provenance?: ChannelMessageMetadata
): UIMessage | undefined {
  // Resolved anywhere means resolved: a resumed turn can carry the same tool call in more than
  // one assistant message, and a second click on a decided call must not resolve a stale copy.
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const part of (message.parts ?? []) as any[]) {
      if (part && typeof part === "object" && part.toolCallId === resolution.toolCallId) {
        if (isResolvedToolState(part.state)) return undefined;
      }
    }
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role !== "assistant") continue;
    for (const part of (message.parts ?? []) as any[]) {
      if (!part || typeof part !== "object" || part.toolCallId !== resolution.toolCallId) continue;
      const type = part.type;
      const isTool =
        typeof type === "string" && (type.startsWith("tool-") || type === "dynamic-tool");
      if (!isTool) continue;
      if (part.state !== "input-available") return undefined;
      const slimPart: Record<string, unknown> = {
        type,
        toolCallId: resolution.toolCallId,
        state: "output-available",
        output: resolution.output,
      };
      if (type === "dynamic-tool" && typeof part.toolName === "string")
        slimPart.toolName = part.toolName;
      return {
        id: message.id,
        role: "assistant",
        parts: [slimPart],
        ...(provenance ? { metadata: provenance } : {}),
      } as unknown as UIMessage;
    }
  }
  return undefined;
}

// Default outbound: post the reply text, or nothing when empty (a tool-only / empty turn).
function defaultChannelOutbound(reply: ChannelReply): ChannelMessage | null {
  return reply.text ? { text: reply.text } : null;
}

// Resolve a lifecycle reaction choice to one emoji name for this turn: call a resolver if given, then
// pick one at random from an array. Returns undefined to skip (no choice / empty).
export async function resolveReactionChoice(
  choice: ChannelReactionChoice | undefined,
  event: unknown
): Promise<string | undefined> {
  if (choice == null) return undefined;
  let value: string | string[] | null | undefined =
    typeof choice === "function" ? await choice(event) : choice;
  if (Array.isArray(value)) {
    if (value.length === 0) return undefined;
    value = value[Math.floor(Math.random() * value.length)];
  }
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

// Best-effort reaction on the triggering message; a failure never breaks the turn.
async function applyChannelReaction(
  connector: AnyChannelConnector | undefined,
  wireEvent: { event: unknown; deliveryId: string } | undefined,
  reaction: ChannelReaction
): Promise<void> {
  if (!connector?.react || !wireEvent || !reaction.name) return;
  try {
    await connector.react(reaction, { event: wireEvent.event, deliveryId: wireEvent.deliveryId });
  } catch (error) {
    logger.warn("chat.agent: channel reaction failed", { error, name: reaction.name });
  }
}

// The run()-facing reaction surface for a channel turn (flavor 2). Undefined when the connector has no
// `react`, so `payload.channel` is only present when reacting is actually possible.
function buildChannelRunSurface(
  connector: AnyChannelConnector | undefined,
  wireEvent: { event: unknown; deliveryId: string } | undefined,
  handle?: unknown
): ChannelRunSurface | undefined {
  if (!connector) return undefined;
  const canReact = !!connector.react && !!wireEvent;
  if (!canReact && !connector.surface) return undefined;
  const turnCtx = channelTurnCtx(wireEvent, handle);
  let extra: Record<string, unknown> = {};
  if (connector.surface) {
    try {
      extra = connector.surface(turnCtx) ?? {};
    } catch (error) {
      logger.warn("chat.agent: channel surface() threw; continuing without it", { error });
    }
  }
  const noop = async () => {};
  return {
    ...extra,
    react: canReact ? (name) => applyChannelReaction(connector, wireEvent!, { name }) : noop,
    unreact: canReact
      ? (name) => applyChannelReaction(connector, wireEvent!, { name, remove: true })
      : noop,
  };
}

function channelTurnCtx(
  wireEvent: { event: unknown; deliveryId: string } | undefined,
  handle: unknown
): ChannelTurnCtx {
  return {
    ...(wireEvent ? { event: wireEvent.event, deliveryId: wireEvent.deliveryId } : {}),
    ...(handle !== undefined ? { handle } : {}),
    bound: !wireEvent,
  };
}

/**
 * Feed a connector's `progress()` from the UI message stream: a tool call once its input is available,
 * then its result or error. Calls are serialized so the surface sees them in order; a throw is logged.
 * `stop()` refuses further chunks and drains what is already queued, so a slow first post does not
 * lose the results behind it, and nothing new lands after the turn ended.
 */
function makeChannelProgressObserver(
  connector: AnyChannelConnector,
  wireEvent: { event: unknown; deliveryId: string } | undefined,
  handle: unknown
): ChannelStreamEditor {
  const progress = connector.progress!;
  const turnCtx = channelTurnCtx(wireEvent, handle);
  const toolNames = new Map<string, string>();
  const toolTitles = new Map<string, string>();
  let chain: Promise<void> = Promise.resolve();
  let stopped = false;

  const emit = (event: ChannelProgressEvent) => {
    chain = chain.then(async () => {
      try {
        await progress(event, turnCtx);
      } catch (error) {
        logger.warn("chat.agent: channel progress() failed; continuing", {
          error,
          type: event.type,
        });
      }
    });
  };

  return {
    observe(chunk: unknown) {
      if (stopped) return;
      const c = chunk as {
        type?: string;
        toolCallId?: string;
        toolName?: string;
        input?: unknown;
        output?: unknown;
        errorText?: string;
        preliminary?: boolean;
        title?: string;
      };
      if (!c?.type || !c.toolCallId) return;
      if (c.title) toolTitles.set(c.toolCallId, c.title);
      const title = toolTitles.get(c.toolCallId);
      const titled = title ? { title } : {};
      if (c.type === "tool-input-start" && c.toolName) {
        toolNames.set(c.toolCallId, c.toolName);
        return;
      }
      if (c.type === "tool-input-available") {
        const toolName = c.toolName ?? toolNames.get(c.toolCallId) ?? "tool";
        toolNames.set(c.toolCallId, toolName);
        emit({ type: "tool-call", toolCallId: c.toolCallId, toolName, ...titled, input: c.input });
        return;
      }
      if (c.type === "tool-output-available" && !c.preliminary) {
        emit({
          type: "tool-result",
          toolCallId: c.toolCallId,
          toolName: toolNames.get(c.toolCallId) ?? "tool",
          ...titled,
          output: c.output,
        });
        return;
      }
      if (c.type === "tool-output-error") {
        emit({
          type: "tool-error",
          toolCallId: c.toolCallId,
          toolName: toolNames.get(c.toolCallId) ?? "tool",
          ...titled,
          errorText: c.errorText ?? "tool failed",
        });
      }
    },
    async stop() {
      stopped = true;
      await chain;
    },
  };
}

/** Re-send `working` this often during a long turn: Slack drops a processing status after an hour. */
const CHANNEL_WORKING_REFRESH_MS = 50 * 60 * 1000;

/**
 * Report a session's lifecycle to its connector in order, one call at a time, and re-send `working`
 * while a long turn runs. Every report bumps a sequence number and a refresh only fires while its
 * `working` is still the latest report, so a refresh can never land after the turn went idle.
 */
function makeChannelLifecycleReporter() {
  let chain: Promise<void> = Promise.resolve();
  let seq = 0;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const clearRefresh = () => {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = undefined;
  };

  const enqueue = (
    connector: AnyChannelConnector,
    state: ChannelLifecycleState,
    ctx: ChannelLifecycleCtx,
    reportSeq: number
  ) => {
    chain = chain.then(async () => {
      if (ctx.refresh && reportSeq !== seq) return;
      try {
        await connector.lifecycle!(state, ctx);
      } catch (error) {
        logger.warn("chat.agent: channel lifecycle() failed; continuing", { error, state });
      }
    });
    return chain;
  };

  return {
    report(
      connector: AnyChannelConnector | undefined,
      state: ChannelLifecycleState,
      ctx: ChannelLifecycleCtx
    ): Promise<void> {
      if (!connector?.lifecycle || closed) return Promise.resolve();
      if (state === "closed") closed = true;
      const reportSeq = ++seq;
      clearRefresh();
      const done = enqueue(connector, state, ctx, reportSeq);
      if (state === "working") {
        const arm = () => {
          refreshTimer = setTimeout(() => {
            if (reportSeq !== seq) return;
            void enqueue(
              connector,
              "working",
              { ...ctx, firstTurn: false, refresh: true },
              reportSeq
            );
            arm();
          }, CHANNEL_WORKING_REFRESH_MS);
          (refreshTimer as { unref?: () => void }).unref?.();
        };
        arm();
      }
      return done;
    },
    dispose: clearRefresh,
  };
}

/**
 * The assistant message with the given pending tool calls resolved as stopped (`output-error`), for
 * a stop that arrives while the session waits on a human decision. Undefined when none matched.
 */
function stopPendingToolCalls(
  message: UIMessage,
  toolCallIds: Set<string>,
  errorText: string
): UIMessage | undefined {
  let changed = false;
  const parts = ((message.parts ?? []) as any[]).map((part) => {
    if (
      part &&
      typeof part === "object" &&
      toolCallIds.has(part.toolCallId) &&
      part.state === "input-available"
    ) {
      changed = true;
      return { ...part, state: "output-error", errorText };
    }
    return part;
  });
  return changed ? ({ ...message, parts } as UIMessage) : undefined;
}

/**
 * Feed a connector's native reply stream from the UI message stream: text deltas as they arrive, and
 * tool progress when the stream accepts it. `stop()` only refuses further chunks; the turn boundary
 * ends the stream itself with the turn's outcome.
 */
function makeChannelReplyStreamObserver(stream: ChannelReplyStream): ChannelStreamEditor {
  const toolNames = new Map<string, string>();
  const toolTitles = new Map<string, string>();
  let stopped = false;
  const safe = (fn: () => void) => {
    try {
      fn();
    } catch (error) {
      logger.warn("chat.agent: channel reply stream threw; continuing", { error });
    }
  };
  return {
    observe(chunk: unknown) {
      if (stopped) return;
      const c = chunk as {
        type?: string;
        delta?: unknown;
        toolCallId?: string;
        toolName?: string;
        input?: unknown;
        output?: unknown;
        errorText?: string;
        preliminary?: boolean;
        title?: string;
      };
      if (c?.type === "text-delta" && typeof c.delta === "string") {
        const delta = c.delta;
        safe(() => stream.text(delta));
        return;
      }
      if (!stream.progress || !c?.type || !c.toolCallId) return;
      const toolCallId = c.toolCallId;
      if (c.title) toolTitles.set(toolCallId, c.title);
      const title = toolTitles.get(toolCallId);
      const titled = title ? { title } : {};
      if (c.type === "tool-input-start" && c.toolName) {
        toolNames.set(toolCallId, c.toolName);
      } else if (c.type === "tool-input-available") {
        const toolName = c.toolName ?? toolNames.get(toolCallId) ?? "tool";
        toolNames.set(toolCallId, toolName);
        safe(() =>
          stream.progress!({ type: "tool-call", toolCallId, toolName, ...titled, input: c.input })
        );
      } else if (c.type === "tool-output-available" && !c.preliminary) {
        const toolName = toolNames.get(toolCallId) ?? "tool";
        safe(() =>
          stream.progress!({
            type: "tool-result",
            toolCallId,
            toolName,
            ...titled,
            output: c.output,
          })
        );
      } else if (c.type === "tool-output-error") {
        const toolName = toolNames.get(toolCallId) ?? "tool";
        const errorText = c.errorText ?? "tool failed";
        safe(() =>
          stream.progress!({ type: "tool-error", toolCallId, toolName, ...titled, errorText })
        );
      }
    },
    stop() {
      stopped = true;
    },
  };
}

function composeChannelObservers(observers: ChannelStreamEditor[]): ChannelStreamEditor {
  return {
    observe(chunk) {
      for (const o of observers) o.observe(chunk);
    },
    async stop() {
      await Promise.all(observers.map((o) => o.stop()));
    },
  };
}

// "stream" egress: as the reply streams, debounce-edit the ack message (previousRef) with the growing
// text. Trailing-edge, one edit per interval (Slack chat.update ~1/s); the turn-complete final edit is
// the authoritative last write. Best-effort: an edit failure is logged, never fatal.
const CHANNEL_STREAM_EDIT_INTERVAL_MS = 1000;
function makeChannelStreamEditor<TEvent>(
  connector: ChannelConnector<TEvent>,
  channelEvent: { event: unknown; deliveryId: string },
  ackRef: string,
  handle?: unknown
) {
  const outbound = connector.outbound ?? defaultChannelOutbound;
  let latest = "";
  let lastSent = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlightPromise: Promise<void> | undefined;
  let stopped = false;

  const arm = () => {
    if (stopped || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      void edit();
    }, CHANNEL_STREAM_EDIT_INTERVAL_MS);
  };

  const edit = async () => {
    if (stopped || inFlightPromise) return;
    const text = latest;
    if (text === lastSent) return;
    const message = outbound({
      text,
      message: { id: ackRef, role: "assistant", parts: [{ type: "text", text }] } as UIMessage,
      final: false,
      stopped: false,
    });
    if (!message) return;
    inFlightPromise = (async () => {
      try {
        await connector.send!(message, {
          event: channelEvent.event as TEvent,
          handle,
          deliveryId: channelEvent.deliveryId,
          previousRef: ackRef,
          mode: "stream",
          final: false,
          bound: false,
        });
        lastSent = text;
      } catch (error) {
        logger.warn("chat.agent: channel stream edit failed", { error });
      } finally {
        inFlightPromise = undefined;
        if (!stopped && latest !== lastSent) arm();
      }
    })();
    await inFlightPromise;
  };

  return {
    observe(chunk: unknown) {
      if (stopped) return;
      const c = chunk as { type?: string; delta?: unknown };
      if (c?.type === "text-delta" && typeof c.delta === "string") {
        latest += c.delta;
        arm();
      }
    },
    async stop() {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (inFlightPromise) {
        try {
          await inFlightPromise;
        } catch {}
      }
    },
  };
}

type ChannelStreamEditor = { observe(chunk: unknown): void; stop(): void | Promise<void> };

/**
 * Wrap the reply stream so it debounce-edits the channel message as it streams.
 * Both `flush` (the stream completed) and `cancel` (the stream was aborted or
 * cancelled downstream) stop the editor, so a pending debounce timer can never
 * fire an edit after the turn ended, onto a message the next turn already owns.
 */
/**
 * Feed every chunk of a stream to `editor`. By default the editor is stopped when the stream ends or
 * is cancelled (one stream per turn, the automatic pipe). With `stopOnEnd: false` the editor outlives
 * the stream, for a turn whose run() pipes several streams through `chat.pipe()`; the turn boundary
 * stops it.
 */
function makeChannelStreamTap(
  editor: ChannelStreamEditor,
  options: { stopOnEnd?: boolean } = {}
): TransformStream<unknown, unknown> {
  const stopOnEnd = options.stopOnEnd ?? true;
  const transformer: {
    transform(chunk: unknown, controller: TransformStreamDefaultController<unknown>): void;
    flush(): Promise<void>;
    cancel?: (reason?: unknown) => Promise<void>;
  } = {
    transform(chunk, controller) {
      editor.observe(chunk);
      controller.enqueue(chunk);
    },
    async flush() {
      if (stopOnEnd) await editor.stop();
    },
    async cancel() {
      if (stopOnEnd) await editor.stop();
    },
  };
  return new TransformStream<unknown, unknown>(transformer);
}

export {
  makeChannelStreamEditor as __makeChannelStreamEditorForTests,
  makeChannelStreamTap as __makeChannelStreamTapForTests,
  makeChannelProgressObserver as __makeChannelProgressObserverForTests,
  makeChannelLifecycleReporter as __makeChannelLifecycleReporterForTests,
};

type ChatLatchReason = "settled" | "run-ended";

/**
 * Per-chat latches for work the run loop does AFTER it writes `trigger:turn-complete`. The loop
 * opens a latch before writing the chunk and settles it once that work has finished, so a caller
 * that saw the chunk can wait for it instead of guessing with timers. One latch per chat at a
 * time (opening an open one keeps it); a chat with no open latch is quiet.
 */
function createChatLatches() {
  const latches = new Map<
    string,
    { promise: Promise<ChatLatchReason>; settle: (reason: ChatLatchReason) => void }
  >();
  return {
    open(chatId: string): void {
      if (latches.has(chatId)) return;
      let settle!: (reason: ChatLatchReason) => void;
      const promise = new Promise<ChatLatchReason>((resolve) => (settle = resolve));
      latches.set(chatId, { promise, settle });
    },
    /** `"run-ended"` marks a settle made as the run exits, so a waiter knows the run itself is over. */
    settle(chatId: string, reason: ChatLatchReason = "settled"): void {
      const latch = latches.get(chatId);
      if (!latch) return;
      latches.delete(chatId);
      latch.settle(reason);
    },
    /** Why the latch settled; `undefined` when nothing is open. */
    async wait(chatId: string): Promise<ChatLatchReason | undefined> {
      return latches.get(chatId)?.promise;
    },
  };
}

/** The channel egress after the chunk: the final `send()` and the done/error reactions. */
const channelEgressLatches = createChatLatches();
/** The post-turn hooks after the chunk: `onTurnComplete` and the turn-complete transcript save. */
const postTurnHookLatches = createChatLatches();

/** Resolves once the post-turn channel egress for `chatId` has finished (immediately when none is running). */
export async function __waitForChannelEgressForTests(
  chatId: string
): Promise<ChatLatchReason | undefined> {
  return channelEgressLatches.wait(chatId);
}

/** Resolves once the post-turn hooks for `chatId` have finished (immediately when none are running). */
export async function __waitForPostTurnHooksForTests(
  chatId: string
): Promise<ChatLatchReason | undefined> {
  return postTurnHookLatches.wait(chatId);
}

// The `action` type onAction receives: the actionSchema output (when set) unioned with the action
// envelopes of any listed chat.event descriptors. ChatEventActions<[]> is `never`, so it collapses
// cleanly when no events are listed; `unknown` is kept only when neither source is present.
type ChatActionType<
  TActionSchema extends TaskSchema | undefined,
  TW extends readonly AnyChatEvent[],
> = [TActionSchema] extends [TaskSchema]
  ? inferSchemaOut<TActionSchema> | ChatEventActions<TW>
  : [TW] extends [readonly []]
    ? unknown
    : ChatEventActions<TW>;

export type ChatAgentOptions<
  TIdentifier extends string,
  TClientDataSchema extends TaskSchema | undefined = undefined,
  TUIMessage extends UIMessage = UIMessage,
  TActionSchema extends TaskSchema | undefined = undefined,
  TTools extends ToolSet = ToolSet,
  TW extends readonly AnyChatEvent[] = [],
  TChannels extends readonly AnyChannelConnector[] = [],
> = Omit<
  TaskOptions<
    TIdentifier,
    ChatTaskWirePayload<TUIMessage, inferSchemaIn<TClientDataSchema>>,
    unknown
  >,
  "run" | "retry"
> & {
  /**
   * Fallback machine preset to use when an attempt fails with an
   * out-of-memory (OOM) error. Setting this enables a single OOM retry:
   * the next attempt boots on the larger machine, and the chat picks
   * up via the standard continuation path (same `chatId` / Session,
   * accumulator rebuilds via `hydrateMessages` or post-`onTurnStart`
   * persisted state).
   *
   * Set `machine` (top-level `TaskOptions`) to control the *default*
   * machine the agent runs on. `oomMachine` is the *retry-only* swap.
   *
   * Note: an OOM retry restarts the entire turn from the top — the
   * model call and any in-flight tool executes re-run on the larger
   * machine. Make tool executes idempotent or persist results before
   * returning if you can't tolerate re-execution.
   *
   * Generic `retry` options are not exposed on `chat.agent` because
   * arbitrary retries against an LLM-driven loop tend to be expensive
   * and side-effecting. If you need richer retry semantics, drop down
   * to `chat.task` (the raw primitive).
   *
   * @example
   * ```ts
   * chat.agent({
   *   id: "my-chat",
   *   machine: "small-1x",
   *   oomMachine: "medium-2x",
   *   run: async ({ messages, signal }) =>
   *     streamText({ model, messages, abortSignal: signal }),
   * });
   * ```
   */
  oomMachine?: MachinePresetName;

  /**
   * What to do when the session's `externalDeploymentId` no longer names the deployment
   * this run is on — after a redeploy re-pins the session, say.
   *
   * - `"follow"` (default) hands the conversation to the pinned deployment at the next
   *   turn boundary, so no `chat.requestUpgrade()` of your own is needed.
   * - `"hold"` stays put until you ask to move. Manual `chat.requestUpgrade()` works either way.
   * - `"follow-mid-turn"` does everything `"follow"` does, and also moves a turn that is still
   *   running: when this run's version is below the skew protection threshold for this agent,
   *   the turn stops after its current step and a run on the current deployment continues the
   *   same reply from the next step. Without it, a running turn finishes on its version and the
   *   conversation moves at the next message.
   *
   * Pin following is ignored for sessions with no pin, and for sessions using `lockToVersion`.
   */
  versionSkew?: ChatVersionSkewPolicy;

  /**
   * Controls which chat content the chat runtime records on its spans in the run trace.
   *
   * - `recordUserMessage` (default `true`) records the last user message as `chat.user_message`
   *   and as the turn span's preview text, and messages sent mid-turn as `pending.messages`.
   * - `recordClientData` (default `true`) records the raw `clientData` sent by the frontend as
   *   `chat.client_data`.
   *
   * Set either to `false` to keep that content out of telemetry. Content recorded by the AI SDK's
   * own spans is controlled separately, through `experimental_telemetry` on the model call.
   *
   * @example
   * ```ts
   * chat.agent({
   *   id: "my-chat",
   *   telemetry: { recordUserMessage: false, recordClientData: false },
   *   run: async ({ messages, signal, streamText }) =>
   *     streamText({ model, messages, abortSignal: signal }),
   * });
   * ```
   */
  telemetry?: {
    recordUserMessage?: boolean;
    recordClientData?: boolean;
  };

  /**
   * Schema for validating `clientData` from the frontend.
   * Accepts Zod, ArkType, Valibot, or any supported schema library.
   * When provided, `clientData` is parsed and typed in all hooks and `run`.
   *
   * @example
   * ```ts
   * import { z } from "zod";
   *
   * chat.agent({
   *   id: "my-chat",
   *   clientDataSchema: z.object({ model: z.string().optional(), userId: z.string() }),
   *   run: async ({ messages, clientData, ctx, signal }) => {
   *     // clientData is typed as { model?: string; userId: string }
   *     // ctx is the same TaskRunContext as in task({ run: (payload, { ctx }) => ... })
   *   },
   * });
   * ```
   */
  clientDataSchema?: TClientDataSchema;

  /**
   * Schema for validating custom actions sent via `transport.sendAction()`.
   *
   * When the frontend sends `trigger: "action"`, the `action` payload is
   * parsed against this schema before reaching `onAction`. Invalid actions
   * throw and abort the turn.
   *
   * @example
   * ```ts
   * import { z } from "zod";
   *
   * chat.agent({
   *   id: "my-chat",
   *   actionSchema: z.discriminatedUnion("type", [
   *     z.object({ type: z.literal("undo") }),
   *     z.object({ type: z.literal("rollback"), targetMessageId: z.string() }),
   *   ]),
   *   onAction: async ({ action }) => {
   *     if (action.type === "undo") chat.history.slice(0, -2);
   *     if (action.type === "rollback") chat.history.rollbackTo(action.targetMessageId);
   *   },
   *   run: async ({ messages, signal }) => { ... },
   * });
   * ```
   */
  actionSchema?: TActionSchema;

  /**
   * Called when the frontend sends a custom action via `transport.sendAction()`.
   *
   * Actions are not turns. They fire `hydrateMessages` (if configured) and
   * `onAction` only — no `onTurnStart` / `prepareMessages` /
   * `onBeforeTurnComplete` / `onTurnComplete`, no `run()`. Use
   * `chat.history.*` inside `onAction` to mutate state.
   *
   * To answer after the edit, return `chat.turn()`: the edit is applied and
   * snapshotted, then a turn runs on the result with every turn guarantee. An
   * action that returns nothing is a state edit only. Returning anything else
   * is an error; a response can no longer be returned directly.
   */
  /**
   * Inbound `chat.event(...)` descriptors this agent handles. Listing one subscribes this agent to the
   * descriptor's endpoint: each verified delivery goes to the session its `key` names and arrives at
   * `onAction` as a `{ type, event, source, headers, deliveryId, externalDeliveryId, endpoint }` envelope whose `type` is
   * the descriptor's `type`. The same descriptor listed on another agent is a second subscriber on the
   * same endpoint.
   */
  events?: TW;

  /**
   * Inbound chat frontends (Slack, etc.) via `chat.channels.*`. Listing one subscribes this agent to
   * the connector's endpoint, routing verified events to a durable per-key session as turns: the
   * connector's `inbound()` maps the raw event to the turn's message, `run()` fires as normal, and the
   * reply streams back to the channel. Use the connector's `filter` to ignore events.
   */
  channels?: TChannels;

  onAction?: (
    event: ActionEvent<
      ChatActionType<TActionSchema, TW>,
      inferSchemaOut<TClientDataSchema>,
      TUIMessage
    >
  ) => Promise<void | ActionTurn> | void | ActionTurn;

  /**
   * The tools available to this agent.
   *
   * `chat.agent` doesn't call the model for you. Your tools still go to
   * `streamText({ tools })` inside `run()`. Declaring them here additionally
   * lets the SDK re-run each tool's
   * [`toModelOutput`](https://ai-sdk.dev/docs/ai-sdk-core/tools-and-tool-calling#tomodeloutput)
   * when it re-converts persisted history on later turns. Without this, the
   * AI SDK has no `tools` to look up `toModelOutput` against, so a tool's
   * transformed result (e.g. raw image bytes → an image content part, or a
   * sub-agent summary) silently degrades to its raw JSON output from turn 2
   * onward.
   *
   * Only `inputSchema` and `toModelOutput` are read during conversion (never
   * `execute`), so you may pass a lightweight map if you keep heavy execute
   * deps out of this module.
   *
   * Pass either a static `ToolSet` or a function of per-turn context (for
   * tools that depend on the user, a feature flag, etc.). The resolved set is
   * available on the `run()` payload as `tools`.
   *
   * @example
   * ```ts
   * const tools = { read_file, search };
   * chat.agent({
   *   tools,
   *   run: async ({ messages, tools, signal }) =>
   *     streamText({ model, messages, tools, abortSignal: signal }),
   * });
   * ```
   */
  tools?:
    | TTools
    | ((event: ResolveToolsEvent<inferSchemaOut<TClientDataSchema>>) => TTools | Promise<TTools>);

  /**
   * The run function for the chat task.
   *
   * Receives a `ChatTaskRunPayload` with the conversation messages, chat session ID,
   * trigger type, task `ctx` (same as `task({ run })`’s second argument), and abort signals
   * (`signal`, `cancelSignal`, `stopSignal`).
   *
   * **Auto-piping:** If this function returns a value with `.toUIMessageStream()`,
   * the stream is automatically piped to the frontend.
   */
  run: (payload: ChatTaskRunPayload<inferSchemaOut<TClientDataSchema>, TTools>) => Promise<unknown>;

  /**
   * Called once at the start of every run boot — for the initial run, for
   * preloaded runs, AND for reactive continuation runs (post-cancel /
   * crash / `endRun` / `requestUpgrade` / OOM retry).
   *
   * Use this for per-process setup that needs to run every time a fresh
   * worker picks up the chat: initialize `chat.local` state, open
   * per-process resources, or re-hydrate customer state from your DB
   * on continuation. Branch on `continuation` to decide whether to load
   * existing state vs. start fresh.
   *
   * Fires BEFORE `onPreload` (preloaded path) and `onChatStart`
   * (first-message path), so `chat.local` is safe to read in those hooks.
   *
   * Does NOT fire when the same run resumes from snapshot via the
   * idle-window suspend/resume path — use `onChatResume` for that.
   *
   * @example
   * ```ts
   * onBoot: async ({ chatId, clientData, continuation }) => {
   *   const user = await db.user.findFirst({ where: { id: clientData.userId } });
   *   userContext.init({ name: user.name, plan: user.plan });
   *   if (continuation) {
   *     // re-hydrate any per-chat in-memory state from your DB
   *   }
   * }
   * ```
   */
  onBoot?: (event: BootEvent<inferSchemaOut<TClientDataSchema>>) => Promise<void> | void;

  /**
   * Recovery boot hook — fires once on a continuation run that inherited
   * in-flight state from a dead predecessor (cancel / crash / OOM /
   * deploy eviction / `chat.requestUpgrade()`). The runtime reads both
   * stream tails past the last `turn-complete` cursor and hands the
   * customer the recovered pieces (settled chain, in-flight users,
   * partial assistant, pending tool calls) so the chain can be shaped
   * before the first recovered turn fires.
   *
   * Does NOT fire when there's nothing to recover — e.g. a clean
   * continuation after `chat.endRun()` with no buffered user, a fresh
   * chat, or an OOM retry on top of a complete snapshot.
   *
   * Fires regardless of who owns the model's context; a `hydrateMessages`
   * hook or a storage `loadContext` receives the recovered tail in
   * `previousMessages` on the next turn.
   *
   * Defaults (returned when the hook is omitted or returns no field):
   *   - With two or more in-flight users, the partial and the user it
   *     was answering are spliced into the chain:
   *     `chain` = `[...settledMessages, inFlightUsers[0], partialAssistant]`
   *     and `recoveredTurns` = `inFlightUsers.slice(1)`.
   *   - Otherwise `chain` = `settledMessages` (drop the orphan partial)
   *     and `recoveredTurns` = `inFlightUsers` (re-dispatch every user)
   *     — so a single interrupted user is answered on the new run.
   *
   * @example
   * ```ts
   * onRecoveryBoot: async ({ partialAssistant, inFlightUsers, writer, cause }) => {
   *   writer.write({
   *     type: "data-chat-recovery",
   *     id: generateId(),
   *     data: { cause, partial: partialAssistant?.id },
   *   });
   *   return {}; // accept defaults: drop partial, re-dispatch users
   * }
   * ```
   */
  onRecoveryBoot?: (
    event: RecoveryBootEvent<TUIMessage>
  ) => Promise<RecoveryBootResult<TUIMessage> | void> | RecoveryBootResult<TUIMessage> | void;

  /**
   * Called when a preloaded run starts, before the first message arrives.
   *
   * Use this to initialize state, create DB records, and load context early —
   * so everything is ready when the user's first message comes through.
   *
   * @example
   * ```ts
   * onPreload: async ({ ctx, chatId, clientData }) => {
   *   await db.chat.create({ data: { id: chatId } });
   *   userContext.init(await loadUser(clientData.userId));
   * }
   * ```
   */
  onPreload?: (event: PreloadEvent<inferSchemaOut<TClientDataSchema>>) => Promise<void> | void;

  /**
   * Called exactly once per chat, on the very first user message of the
   * chat's lifetime. Does NOT fire on continuation runs (post-`endRun`,
   * post-waitpoint-timeout, `chat.requestUpgrade`) or on OOM-retry attempts —
   * those are runs of an already-started chat.
   *
   * Use this for one-time chat-setup work — creating the Chat DB row,
   * initializing per-chat in-memory state, minting resources tied to the
   * chat's lifetime. Safe to assume no prior history exists here.
   *
   * For per-turn work, use `onTurnStart`.
   *
   * @example
   * ```ts
   * onChatStart: async ({ ctx, chatId, messages, clientData }) => {
   *   await db.chat.create({ data: { id: chatId, userId: clientData.userId } });
   * }
   * ```
   */
  onChatStart?: (event: ChatStartEvent<inferSchemaOut<TClientDataSchema>>) => Promise<void> | void;

  /**
   * Validate or transform incoming UI messages before they are converted to model
   * messages and accumulated. Fires once per turn with the raw `UIMessage[]` from
   * the wire payload (after cleanup of aborted tool parts).
   *
   * Return the validated messages array. Throw to abort the turn with an error.
   *
   * This is the right place to call the AI SDK's `validateUIMessages` on fresh
   * user input. For HITL continuations (`addToolOutput` /
   * `addToolApproveResponse`), the wire carries a slim assistant message — only
   * the resolved tool parts, with `state` + `output` / `errorText` / `approval`
   * and no `input`. `validateUIMessages` against the AI SDK schema rejects
   * that shape, so filter to user messages (or skip validation entirely) on
   * those turns.
   *
   * @example
   * ```ts
   * import { validateUIMessages } from "ai";
   *
   * chat.agent({
   *   id: "my-chat",
   *   onValidateMessages: async ({ messages }) => {
   *     const userMessages = messages.filter((m) => m.role === "user");
   *     if (userMessages.length > 0) {
   *       await validateUIMessages({ messages: userMessages, tools: chatTools });
   *     }
   *     return messages;
   *   },
   *   run: async ({ messages }) => {
   *     return streamText({ model, messages, tools: chatTools });
   *   },
   * });
   * ```
   */
  onValidateMessages?: (
    event: ValidateMessagesEvent<TUIMessage>
  ) => TUIMessage[] | Promise<TUIMessage[]>;

  /**
   * Load the full message history from your backend on every turn,
   * replacing the built-in linear accumulator.
   *
   * When set, the returned messages become the accumulated state for this turn.
   * The normal accumulation logic (append for submit, replace for regenerate)
   * is skipped entirely — the hook is the source of truth.
   *
   * After the hook returns, any incoming wire messages with matching IDs are
   * auto-merged (handles tool approval responses transparently).
   *
   * Use cases:
   * - Backend trust: prevent clients from injecting fabricated history
   * - Branching conversations (DAGs): load only the active branch
   * - Rollback/undo: exclude undone messages from history
   *
   * @example
   * ```ts
   * chat.agent({
   *   id: "my-chat",
   *   hydrateMessages: async ({ chatId, trigger, incomingMessages }) => {
   *     // Persist the new message
   *     const newMsg = incomingMessages[incomingMessages.length - 1];
   *     if (newMsg && trigger === "submit-message") {
   *       await db.chatMessages.create({ chatId, message: newMsg });
   *     }
   *     // Return the full authoritative history
   *     return db.chatMessages.findMany({ where: { chatId } });
   *   },
   *   run: async ({ messages, signal }) => {
   *     return streamText({ model: openai("gpt-4o"), messages, abortSignal: signal });
   *   },
   * });
   * ```
   *
   * Note: on a channel HITL resume turn (a button click that lands on a fresh
   * run whose accumulator doesn't yet hold the pending tool call), this hook is
   * called twice for the one delivery: once with `incomingMessages: []` to load
   * the chain and locate the pending tool call, then again with the synthesized
   * resolution message so it can be persisted. Keep the hook's read path
   * idempotent.
   */
  hydrateMessages?: (
    event: HydrateMessagesEvent<inferSchemaOut<TClientDataSchema>, TUIMessage>
  ) => TUIMessage[] | Promise<TUIMessage[]>;

  /**
   * Where the conversation is persisted. The runtime calls `save` after
   * every turn, failed turn and history-changing action with the changes
   * since the last save, and `load` once when a new run boots to continue
   * the conversation.
   *
   * Defaults to `defaultStorage`, the platform's snapshot in object storage
   * that the Sessions dashboard renders. Bring your own to write each change
   * to your database; `memoryTranscriptStorage()` is the reference
   * implementation and `runTranscriptStorageTests` from
   * `@trigger.dev/sdk/ai/test` checks yours against the contract.
   *
   * A storage with `loadContext` also owns the model's context on every
   * turn, which is what `hydrateMessages` did. The two cannot be combined.
   *
   * @example
   * ```ts
   * chat.agent({
   *   id: "my-chat",
   *   storage: myPostgresTranscriptStorage,
   *   run: async ({ messages, signal, streamText }) =>
   *     streamText({ model, messages, abortSignal: signal }),
   * });
   * ```
   */
  storage?: TranscriptStorage<inferSchemaOut<TClientDataSchema>>;

  /**
   * Called at the start of every turn, after message accumulation and `onChatStart` (turn 0),
   * but before the `run` function executes.
   *
   * Use this to persist messages before streaming begins, so a mid-stream page refresh
   * still shows the user's message.
   *
   * @example
   * ```ts
   * onTurnStart: async ({ ctx, chatId, uiMessages }) => {
   *   await db.chat.update({ where: { id: chatId }, data: { messages: uiMessages } });
   * }
   * ```
   */
  onTurnStart?: (
    event: TurnStartEvent<inferSchemaOut<TClientDataSchema>, TUIMessage>
  ) => Promise<void> | void;

  /**
   * Called after the response is captured but before the stream closes.
   * The stream is still open, so you can write custom chunks to the frontend
   * (e.g. compaction progress). Use this for compaction, post-processing,
   * or any work where the user should see real-time status updates.
   *
   * @example
   * ```ts
   * onBeforeTurnComplete: async ({ ctx, writer, usage }) => {
   *   if (usage?.inputTokens && usage.inputTokens > 5000) {
   *     writer.write({ type: "data-compaction", id: generateId(), data: { status: "compacting" } });
   *     // ... compact messages ...
   *     chat.setMessages(compactedMessages);
   *     writer.write({ type: "data-compaction", id: generateId(), data: { status: "complete" } });
   *   }
   * }
   * ```
   */
  onBeforeTurnComplete?: (
    event: BeforeTurnCompleteEvent<inferSchemaOut<TClientDataSchema>, TUIMessage>
  ) => Promise<void> | void;

  /**
   * Called when conversation compaction occurs (via `chat.compact()` or
   * `chat.compactionStep()`). Use for logging, billing, or persisting the summary.
   *
   * @example
   * ```ts
   * onCompacted: async ({ ctx, summary, totalTokens, chatId }) => {
   *   logger.info("Compacted", { totalTokens, chatId });
   *   await db.compactionLog.create({ data: { chatId, summary } });
   * }
   * ```
   */
  onCompacted?: (event: CompactedEvent) => Promise<void> | void;

  /**
   * Automatic context compaction. When provided, compaction runs automatically
   * in both the inner loop (prepareStep, between tool-call steps) and the
   * outer loop (between turns, for single-step responses where prepareStep
   * never fires).
   *
   * The `shouldCompact` callback decides when to compact, and `summarize`
   * generates the summary. The prepareStep is auto-injected into
   * `chat.toStreamTextOptions()` — if you provide your own `prepareStep`
   * after spreading, it overrides the auto-injected one.
   *
   * @example
   * ```ts
   * chat.agent({
   *   id: "my-chat",
   *   compaction: {
   *     shouldCompact: ({ totalTokens }) => (totalTokens ?? 0) > 80_000,
   *     summarize: async (messages) =>
   *       generateText({ model, messages: [...messages, { role: "user", content: "Summarize." }] })
   *         .then((r) => r.text),
   *   },
   *   run: async ({ messages, signal }) => {
   *     return streamText({ ...chat.toStreamTextOptions({ registry }), messages });
   *   },
   * });
   * ```
   */
  /**
   * A provider registry, so the runtime can resolve the managed prompt's model
   * for the `streamText` it hands to `run()`. Only needed when you set a model
   * through `chat.prompt.set()` and want the bound `streamText` to honour it.
   */
  registry?: ToStreamTextOptionsOptions["registry"];

  /**
   * The agent's system prompt. Injected instructions append to it, and the
   * `streamText` handed to `run()` carries it without a spread.
   *
   * Set it here, at the call site, or through `chat.prompt.set()` for versioned
   * config, but only in one of them.
   */
  system?: ToStreamTextOptionsOptions["system"];

  /**
   * Mark the system prompt for provider-side caching, the same sugar
   * `chat.toStreamTextOptions({ cacheControl })` takes. See
   * [prompt caching](/ai-chat/prompt-caching).
   */
  cacheControl?: ToStreamTextOptionsOptions["cacheControl"];

  /**
   * Provider options for the system block, when `cacheControl` is not enough.
   * Takes precedence over `cacheControl`.
   */
  systemProviderOptions?: ToStreamTextOptionsOptions["systemProviderOptions"];

  compaction?: ChatAgentCompactionOptions<TUIMessage>;

  /**
   * Configure how messages that arrive during streaming are handled.
   *
   * By default, messages queue for the next turn. When `shouldInject` is provided
   * and returns `true`, messages are injected between tool-call steps via
   * `prepareStep` — allowing users to steer the agent mid-execution.
   *
   * @example
   * ```ts
   * pendingMessages: {
   *   shouldInject: ({ steps }) => steps.length > 0,
   *   onReceived: ({ message }) => logger.info("Steering message received"),
   * },
   * ```
   */
  pendingMessages?: PendingMessagesOptions<TUIMessage>;

  /**
   * Called after each assistant response completes. Use to persist the
   * conversation to your database after each assistant response.
   *
   * @example
   * ```ts
   * onTurnComplete: async ({ ctx, chatId, messages }) => {
   *   await db.chat.update({ where: { id: chatId }, data: { messages } });
   * }
   * ```
   */
  onTurnComplete?: (
    event: TurnCompleteEvent<inferSchemaOut<TClientDataSchema>, TUIMessage>
  ) => Promise<void> | void;

  /**
   * Maximum number of conversational turns (message round-trips) a single run
   * will handle before ending. After this many turns the run completes
   * normally and the next message will start a fresh run.
   *
   * @default 100
   */
  maxTurns?: number;

  /**
   * How long to wait for the next message before timing out and ending the run.
   * Accepts any duration string (e.g. `"1h"`, `"30m"`).
   *
   * @default "1h"
   */
  turnTimeout?: string;

  /**
   * How long (in seconds) the run stays idle (active, using compute) after each
   * turn, waiting for the next message. During this window responses are instant.
   * After this timeout the run suspends (frees compute) and waits via
   * `inputStream.wait()`.
   *
   * Set to `0` to suspend immediately after each turn.
   *
   * @default 30
   */
  idleTimeoutInSeconds?: number;

  /**
   * How long the `chatAccessToken` (scoped to this run) remains valid. It
   * is the token handed to the lifecycle hooks, and the one you persist
   * from them. Clients renew their own token through the transport's
   * `accessToken` callback, not through this one.
   *
   * Accepts a duration string (e.g. `"1h"`, `"30m"`, `"2h"`).
   *
   * @default "1h"
   */
  chatAccessTokenTTL?: string;

  /**
   * How long (in seconds) the run stays idle after `onPreload` fires,
   * waiting for the first message before suspending.
   *
   * Only applies to preloaded runs (triggered via `transport.preload()`).
   * Takes precedence over `transport.preload(..., { idleTimeoutInSeconds })`
   * and over {@link ChatAgentOptions.idleTimeoutInSeconds}.
   *
   * @default Same as `idleTimeoutInSeconds`
   */
  preloadIdleTimeoutInSeconds?: number;

  /**
   * How long to wait (suspended) for the first message after a preloaded run starts.
   * If no message arrives within this time, the run ends.
   *
   * Only applies to preloaded runs.
   *
   * @default Same as `turnTimeout`
   */
  preloadTimeout?: string;

  /**
   * Transform model messages before they're used anywhere — in `run()`,
   * in compaction rebuilds, and in compaction results.
   *
   * Define once, applied everywhere. Use for Anthropic cache breaks,
   * injecting system context, stripping PII, etc.
   *
   * @example
   * ```ts
   * prepareMessages: async ({ messages, reason }) => {
   *   // Add Anthropic cache breaks to the last message
   *   if (messages.length === 0) return messages;
   *   const last = messages[messages.length - 1];
   *   return [...messages.slice(0, -1), {
   *     ...last,
   *     providerOptions: { ...last.providerOptions, anthropic: { cacheControl: { type: "ephemeral" } } },
   *   }];
   * }
   * ```
   */
  prepareMessages?: (
    event: PrepareMessagesEvent<inferSchemaOut<TClientDataSchema>>
  ) => ModelMessage[] | Promise<ModelMessage[]>;

  /**
   * Default options for `toUIMessageStream()` when auto-piping or using
   * `turn.complete()` / `chat.pipeAndCapture()`.
   *
   * Controls how the `StreamTextResult` is converted to a `UIMessageChunk`
   * stream — error handling, reasoning/source visibility, metadata, etc.
   *
   * Can be overridden per-turn by calling `chat.setUIMessageStreamOptions()`
   * inside `run()` or lifecycle hooks. Per-turn values are merged on top
   * of these defaults (per-turn wins on conflicts).
   *
   * `onFinish` and `originalMessages` are managed internally and cannot be
   * overridden here. Use `streamText`'s `onFinish` for custom finish
   * handling. `generateMessageId` can be set to control response message
   * ID generation (e.g. UUID-v7).
   *
   * @example
   * ```ts
   * chat.agent({
   *   id: "my-chat",
   *   uiMessageStreamOptions: {
   *     sendReasoning: true,
   *     onError: (error) => error instanceof Error ? error.message : "An error occurred.",
   *   },
   *   run: async ({ messages, signal }) => { ... },
   * });
   * ```
   */
  uiMessageStreamOptions?: ChatUIMessageStreamOptions<TUIMessage>;

  /**
   * Called right before the run suspends to wait for a message.
   *
   * The `phase` discriminator tells you when the suspend happened:
   * - `"preload"`: after `onPreload`, waiting for the first message
   * - `"turn"`: after `onTurnComplete`, waiting for the next message
   *
   * Use this for cleanup before suspension (e.g. disposing sandboxes, closing connections).
   *
   * @example
   * ```ts
   * onChatSuspend: async (event) => {
   *   await disposeExpensiveResources(event.ctx.run.id);
   *   if (event.phase === "turn") {
   *     logger.info("Suspending after turn", { turn: event.turn });
   *   }
   * }
   * ```
   */
  onChatSuspend?: (
    event: ChatSuspendEvent<inferSchemaOut<TClientDataSchema>, TUIMessage>
  ) => Promise<void> | void;

  /**
   * Called right after the run resumes from suspension with a new message.
   *
   * The `phase` discriminator tells you when the resume happened:
   * - `"preload"`: first message arrived after preload suspension
   * - `"turn"`: next message arrived after turn suspension
   *
   * Use this for re-initialization after wake (e.g. warming caches, reconnecting).
   *
   * @example
   * ```ts
   * onChatResume: async (event) => {
   *   warmCache(event.ctx.run.id);
   *   if (event.phase === "turn") {
   *     logger.info("Resumed after turn", { turn: event.turn });
   *   }
   * }
   * ```
   */
  onChatResume?: (
    event: ChatResumeEvent<inferSchemaOut<TClientDataSchema>, TUIMessage>
  ) => Promise<void> | void;

  /**
   * When `true`, the run exits successfully after the preload idle timeout
   * instead of suspending and waiting. The run completes with no turn executed.
   *
   * Use this for "fire and forget" preloads where you only want to do eager
   * initialization. If the user doesn't send a message during the idle window,
   * the run ends cleanly.
   *
   * Only applies to preloaded runs (triggered via `transport.preload()`).
   *
   * @default false
   */
  exitAfterPreloadIdle?: boolean;
};

/**
 * Creates a Trigger.dev task pre-configured for AI SDK chat.
 *
 * - **Pre-types the payload** as `ChatTaskRunPayload` — includes abort signals
 * - **Auto-pipes the stream** if `run` returns a `StreamTextResult`
 * - **Multi-turn**: keeps the conversation in a single run using input streams
 * - **Stop support**: frontend can stop generation mid-stream via the stop input stream
 * - For complex flows, use `pipeChat()` from anywhere inside your task code
 *
 * @example
 * ```ts
 * import { chat } from "@trigger.dev/sdk/ai";
 * import { streamText, convertToModelMessages } from "ai";
 * import { openai } from "@ai-sdk/openai";
 *
 * export const myChat = chat.agent({
 *   id: "my-chat",
 *   run: async ({ messages, signal }) => {
 *     return streamText({
 *       model: openai("gpt-4o"),
 *       messages, // already converted via convertToModelMessages
 *       abortSignal: signal,
 *     });
 *   },
 * });
 * ```
 */
// ─── chat.customAgent ──────────────────────────────────────────────
// A thin wrapper around createTask that marks the task as an agent
// (triggerSource: "agent") so it appears in the playground, but does
// NOT implement the managed lifecycle (no turn loop, no preload, etc.).
// The user's run function receives the raw ChatTaskWirePayload and
// uses composable primitives (chat.messages, chat.MessageAccumulator, etc.).
// ────────────────────────────────────────────────────────────────────

type ChatCustomAgentOptions<
  TIdentifier extends string,
  TClientDataSchema extends TaskSchema | undefined = undefined,
  TUIMessage extends UIMessage = UIMessage,
> = Omit<
  TaskOptions<
    TIdentifier,
    ChatTaskWirePayload<TUIMessage, inferSchemaIn<TClientDataSchema>>,
    unknown
  >,
  "triggerSource" | "agentConfig" | "run"
> & {
  /**
   * Schema for validating `metadata` from the frontend.
   *
   * The initial payload and later `chat.messages` frames are parsed before
   * user code receives them. Invalid submitted turns and async reads write an
   * error chunk followed by `turn-complete`. Messageless boots and active
   * subscriptions use `onClientDataValidationError` and the task log because
   * there is no submitted turn to complete or a response may still be streaming.
   * This validates `metadata` only; raw `action` payloads remain `unknown`.
   */
  clientDataSchema?: TClientDataSchema;
  /**
   * Called when a custom-agent input fails `clientDataSchema` validation.
   *
   * Submitted turns and async reads also write an error chunk followed by
   * `turn-complete`. Messageless boots and active `chat.messages.on()`
   * subscriptions are reported through this callback and the task log only.
   *
   * `payload.metadata` is typed `unknown`: this callback only fires when
   * the metadata failed to parse, so it can be any shape the client sent.
   */
  onClientDataValidationError?: (event: {
    error: unknown;
    payload: ChatTaskWirePayload<TUIMessage, unknown>;
  }) => Promise<void> | void;
  /**
   * When a frame that arrived mid-turn fails `clientDataSchema` validation,
   * decides when the terminal error reaches the client.
   *
   * - `"turn-end"` (default) waits until the turn has closed. A terminal error
   *   written into a live response can close it, so this keeps a bad client
   *   send from truncating an answer the user is already reading.
   * - `"arrival"` writes it as soon as validation fails, which surfaces the
   *   problem sooner at the cost of ending the response in progress.
   *
   * `onClientDataValidationError` and the task log fire on arrival either way;
   * this only governs the stream-visible error. The frame is never delivered as
   * a turn in either mode.
   */
  clientDataReportErrorAt?: "turn-end" | "arrival";
  run: TaskOptions<
    TIdentifier,
    ChatTaskWirePayload<TUIMessage, inferSchemaOut<TClientDataSchema>>,
    unknown
  >["run"];
};

function chatCustomAgent<
  TIdentifier extends string,
  TClientDataSchema extends TaskSchema | undefined = undefined,
  TUIMessage extends UIMessage = UIMessage,
>(
  options: ChatCustomAgentOptions<TIdentifier, TClientDataSchema, TUIMessage>
): Task<TIdentifier, ChatTaskWirePayload<TUIMessage, inferSchemaIn<TClientDataSchema>>, unknown> {
  const {
    clientDataSchema,
    onClientDataValidationError,
    clientDataReportErrorAt,
    run: userRun,
    ...restOptions
  } = options;
  const parseClientData = clientDataSchema ? getSchemaParseFn(clientDataSchema) : undefined;
  const sandboxed = sandboxEnabled(options);
  const parseClientDataSync = clientDataSchema
    ? getChatCustomAgentSyncSchemaParseFn(clientDataSchema)
    : undefined;

  const task = createTask<
    TIdentifier,
    ChatTaskWirePayload<TUIMessage, inferSchemaIn<TClientDataSchema>>,
    unknown
  >({
    ...restOptions,
    triggerSource: "agent",
    agentConfig: { type: "ai-sdk-chat", turnHandover: true },
    run: async (
      payload: ChatTaskWirePayload<TUIMessage, inferSchemaIn<TClientDataSchema>>,
      runOptions
    ) => {
      payload = sanitizeClientWirePayload(payload);
      // Bind the run to its backing Session so module-level helpers
      // (chat.messages, chat.stream, chat.createStopSignal, chat.createSession)
      // resolve to this chat's `.in` / `.out` channels. Address
      // everywhere by `payload.chatId` (the session externalId) so the
      // agent's writes and the transport's reads converge on the same
      // S2 stream key + waitpoint key.
      //
      // The Session row is created server-side by `POST /sessions` (or
      // `chat.createStartSessionAction`) before this run is triggered.
      // No client-side upsert needed.
      locals.set(chatSessionHandleKey, sessions.open(payload.chatId));
      locals.set(chatExternalIdKey, payload.chatId);
      locals.set(chatAgentRunContextKey, runOptions.ctx);
      locals.set(chatCustomAgentRunKey, true);
      locals.set(chatSandboxedRunKey, sandboxed);
      if (parseClientData && parseClientDataSync) {
        locals.set(chatCustomAgentClientDataParserKey, {
          parse: parseClientData,
          parseSync: parseClientDataSync,
        });
      }
      if (onClientDataValidationError) {
        locals.set(
          chatCustomAgentClientDataErrorHandlerKey,
          onClientDataValidationError as ChatCustomAgentClientDataErrorHandler
        );
      }
      locals.set(chatCustomAgentClientDataErrorTimingKey, clientDataReportErrorAt ?? "turn-end");
      // Initialize the turn-complete trim slot so `chat.writeTurnComplete`
      // trims `session.out` back to the previous turn boundary. Without
      // this the slot is undefined and the trim never runs, so `.out`
      // grows without bound for the whole custom-agent surface.
      locals.set(lastTurnCompleteSeqNumKey, { value: undefined });
      markChatAgentRunForStreamsWarning();
      taskContext.setConversationId(payload.chatId);
      stampConversationIdOnActiveSpan(payload.chatId);
      await installChatInputRouter(payload.chatId, {
        resuming: Boolean(payload.continuation),
      });

      // A custom agent's loop is the customer's, so there is no exit site the
      // SDK controls. Perform a requested close when `run()` returns, whatever
      // shape the loop had. Idempotent, so the createSession iterator having
      // already closed on its own exit costs nothing.
      const withClose = async <T>(result: Promise<T> | T): Promise<T> => {
        try {
          return await result;
        } finally {
          await performChatClose();
        }
      };

      // Keep the schema-free path identical to the original custom-agent
      // wrapper, including when userRun starts executing.
      if (!parseClientData) {
        return withClose(userRun(payload, runOptions));
      }

      const isHandoverBoot = payload.trigger === "handover-prepare";
      const isMessagelessBoot =
        payload.trigger === "preload" ||
        (payload.continuation === true &&
          payload.message === undefined &&
          payload.trigger !== "action" &&
          payload.trigger !== "regenerate-message" &&
          !isHandoverBoot);
      const validated = await validateChatCustomAgentPayload(payload, {
        // Preload and continuation boots do not represent a submitted turn,
        // so there is no sender waiting for a terminal frame. Handover errors
        // must be written after the warm response flushes and signals below.
        writeErrorToStream: !isMessagelessBoot && !isHandoverBoot,
      });
      if (validated.ok) {
        return withClose(
          userRun(
            validated.payload as ChatTaskWirePayload<TUIMessage, inferSchemaOut<TClientDataSchema>>,
            runOptions
          )
        );
      }

      if (isHandoverBoot) {
        const signal = await waitForHandover({
          payload,
          timeout: "1h",
          spanName: "waiting for handover signal (invalid clientData)",
        });
        if (!signal || signal.kind === "handover-skip") {
          return;
        }

        // The head-start writer flushes before sending this signal. Writing
        // the terminal error now preserves stream order and closes the stitch.
        await writeChatCustomAgentClientDataErrorToStream(payload);
        return;
      }

      // The Session base payload is sticky across continuation runs. If it is
      // invalid, returning here would boot the same bad metadata again on the
      // next message. Stay attached and wait for a valid wire frame instead.
      const next = await messagesInput.waitWithIdleTimeout({
        idleTimeoutInSeconds: payload.idleTimeoutInSeconds ?? 30,
        timeout: "1h",
        spanName: "waiting for valid clientData",
      });
      if (!next.ok || next.output.trigger === "close") {
        return;
      }

      // Normal input frames omit run-level boot context. Carry it forward so
      // a continuation still tells the custom loop to restore prior state.
      const recoveredPayload = {
        ...next.output,
        continuation: next.output.continuation ?? payload.continuation,
        previousRunId: next.output.previousRunId ?? payload.previousRunId,
        sessionId: next.output.sessionId ?? payload.sessionId,
        idleTimeoutInSeconds: next.output.idleTimeoutInSeconds ?? payload.idleTimeoutInSeconds,
      };

      return withClose(
        userRun(
          recoveredPayload as ChatTaskWirePayload<TUIMessage, inferSchemaOut<TClientDataSchema>>,
          runOptions
        )
      );
    },
  });

  // Register clientDataSchema so the CLI converts it to JSONSchema
  // and stores it as payloadSchema — used by the Playground UI
  if (clientDataSchema) {
    resourceCatalog.updateTaskMetadata(options.id, {
      schema: clientDataSchema as any,
    });
  }

  return task;
}

function chatAgent<
  TIdentifier extends string,
  TClientDataSchema extends TaskSchema | undefined = undefined,
  TUIMessage extends UIMessage = UIMessage,
  TActionSchema extends TaskSchema | undefined = undefined,
  TTools extends ToolSet = ToolSet,
  const TW extends readonly AnyChatEvent[] = [],
  const TChannels extends readonly AnyChannelConnector[] = [],
>(
  options: ChatAgentOptions<
    TIdentifier,
    TClientDataSchema,
    TUIMessage,
    TActionSchema,
    TTools,
    TW,
    TChannels
  >
): Task<TIdentifier, ChatTaskWirePayload<TUIMessage, inferSchemaIn<TClientDataSchema>>, unknown> {
  const {
    run: userRun,
    clientDataSchema,
    onBoot,
    onRecoveryBoot,
    onPreload,
    onChatStart,
    onValidateMessages,
    hydrateMessages,
    storage,
    actionSchema,
    events,
    channels,
    onAction,
    onTurnStart,
    onBeforeTurnComplete,
    onCompacted,
    compaction,
    pendingMessages: pendingMessagesConfig,
    prepareMessages,
    tools: toolsOption,
    onTurnComplete,
    maxTurns = 100,
    turnTimeout = "1h",
    idleTimeoutInSeconds = 30,
    chatAccessTokenTTL = "1h",
    preloadIdleTimeoutInSeconds,
    preloadTimeout,
    uiMessageStreamOptions,
    onChatSuspend,
    onChatResume,
    exitAfterPreloadIdle = false,
    oomMachine,
    registry: promptRegistry,
    system: agentSystem,
    cacheControl: agentCacheControl,
    systemProviderOptions: agentSystemProviderOptions,
    versionSkew,
    telemetry: telemetryOptions,
    ...restOptions
  } = options;

  const sandboxed = sandboxEnabled(options);
  assertSandboxAllowsVersionSkew(versionSkew, sandboxed, `chat.agent: "${options.id}"`);

  const recordUserMessage = telemetryOptions?.recordUserMessage ?? true;
  const recordClientData = telemetryOptions?.recordClientData ?? true;

  if (hydrateMessages) {
    if (storage) {
      throw new Error(
        `chat.agent: "${options.id}" sets both \`hydrateMessages\` and \`storage\`. ` +
          "`hydrateMessages` is deprecated and replaced by the storage: `save` receives every " +
          "change and `loadContext` on the storage owns the model's context. Remove `hydrateMessages`."
      );
    }
    if (typeof (transcriptStorageOverride ?? defaultStorage).loadContext === "function") {
      throw new Error(
        `chat.agent: "${options.id}" sets \`hydrateMessages\` and uses a transcript storage with ` +
          "`loadContext`. Both would own the model's context; keep one."
      );
    }
    warnHydrateMessagesDeprecatedOnce(options.id);
  }

  const parseClientData = clientDataSchema ? getSchemaParseFn(clientDataSchema) : undefined;
  const parseAction = actionSchema ? getSchemaParseFn(actionSchema) : undefined;

  // chat.agent does not expose generic retry options (see docstring on
  // `oomMachine`). The only opt-in is an OOM-triggered machine swap. If
  // `oomMachine` is set we allow one retry on a larger machine; otherwise
  // we keep the historical no-retry default.
  const retry = oomMachine
    ? { maxAttempts: 2, outOfMemory: { machine: oomMachine } }
    : { maxAttempts: 1 };

  const task = createTask<
    TIdentifier,
    ChatTaskWirePayload<TUIMessage, inferSchemaIn<TClientDataSchema>>,
    unknown
  >({
    ...restOptions,
    retry,
    triggerSource: "agent",
    agentConfig: { type: "ai-sdk-chat", versionSkew: versionSkew ?? "follow", turnHandover: true },
    run: async (
      payload: ChatTaskWirePayload<TUIMessage, inferSchemaIn<TClientDataSchema>>,
      { signal: runSignal, ctx }
    ) => {
      payload = sanitizeClientWirePayload(payload);
      locals.set(chatAgentRunContextKey, ctx);
      locals.set(chatCustomAgentRunKey, false);
      locals.set(chatSandboxedRunKey, sandboxed);

      // On AI SDK 7, register the `@ai-sdk/otel` integration (once per process)
      // so `experimental_telemetry` spans flow into the run trace. Awaited here
      // at run boot — before any `streamText` — and a no-op on v5/v6 or when the
      // optional `@ai-sdk/otel` peer isn't installed. See ./aiAutoTelemetry.ts.
      await ensureAiSdkTelemetry();

      // Bind the run to its backing Session so every module-level helper
      // (chat.stream, chat.messages, chat.stopSignal) resolves to this
      // chat's `.in` / `.out` channels.
      //
      // Address everywhere by `payload.chatId` (the session externalId):
      // matches what the transport puts in URL paths and waitpoint keys,
      // and what the server-side trigger flow uses as the session
      // identity. The Session row is created by `POST /sessions` (via
      // `chat.createStartSessionAction` or browser-direct) before this
      // run is triggered — no client-side upsert needed here.
      locals.set(chatSessionHandleKey, sessions.open(payload.chatId));
      locals.set(chatExternalIdKey, payload.chatId);
      // Mutable holder; advances in `writeTurnCompleteChunk` after each turn
      // and is the trim target for the NEXT turn's trim record.
      locals.set(lastTurnCompleteSeqNumKey, { value: undefined });
      markChatAgentRunForStreamsWarning();
      taskContext.setConversationId(payload.chatId);

      // Stamp `gen_ai.conversation.id` on the run-level span. Every
      // nested span inherits the same attribute via
      // `TaskContextSpanProcessor.onStart`.
      const activeSpan = trace.getActiveSpan();
      stampConversationIdOnActiveSpan(payload.chatId, activeSpan);

      // Store static UIMessageStream options in locals so resolveUIMessageStreamOptions() can read them
      if (uiMessageStreamOptions) {
        locals.set(chatUIStreamStaticKey, uiMessageStreamOptions);
      }

      // Store onCompacted hook in locals so chat.compact() can call it
      if (onCompacted) {
        locals.set(chatOnCompactedKey, onCompacted);
      }

      if (prepareMessages) {
        locals.set(chatPrepareMessagesKey, prepareMessages);
      }

      if (toolsOption) {
        // Cast: the option's function form is typed against the parsed
        // `clientData` (`ResolveToolsEvent<inferSchemaOut<...>>`), but the
        // locals key uses the erased `ResolveToolsEvent<unknown>`. The runtime
        // value is identical; this mirrors how `prepareMessages` is stored.
        locals.set(
          chatToolsOptionKey,
          toolsOption as
            | ToolSet
            | ((event: ResolveToolsEvent<unknown>) => ToolSet | Promise<ToolSet>)
        );
        // Static tools are usable immediately. The function form is resolved
        // just before the boot history conversion (with the payload's
        // clientData) and again per-turn (see resolveTurnTools).
        if (typeof toolsOption !== "function") {
          locals.set(chatResolvedToolsKey, toolsOption);
        }
      }

      if (compaction) {
        locals.set(
          chatAgentCompactionKey,
          compaction as unknown as ChatAgentCompactionOptions<UIMessage>
        );
      }

      if (pendingMessagesConfig) {
        locals.set(chatPendingMessagesKey, pendingMessagesConfig);
      }

      let currentWirePayload = payload;
      const continuation = payload.continuation ?? false;
      const previousRunId = payload.previousRunId;
      const preloaded = payload.trigger === "preload";

      // Accumulated model messages across turns. Seeded at boot from a
      // durable snapshot + `session.out` replay (or `hydrateMessages` if
      // registered) — the wire is delta-only now, no longer a seed.
      let accumulatedMessages: ModelMessage[] = [];
      /**
       * Give the model accumulator the steering messages a drain consumed,
       * in the form the model actually received. Appended, never reconverted
       * from the UI lane, so a model-only compaction summary survives. Called
       * on both the success and the error path, before the response or the
       * partial joins the lane, so the order stays steer-then-answer.
       */
      const reconcilePendingSteer = (options?: {
        /** This turn's model delta, as `onTurnComplete.newMessages` reports it. */
        turnNew?: ModelMessage[];
        response?: UIMessage;
      }): PendingSteer[] => {
        const pending = locals.get(chatPendingSteerKey);
        if (!pending || pending.length === 0) return [];
        locals.set(chatPendingSteerKey, []);
        const inlineIds = new Set(
          steeringMarkers(options?.response ? [options.response] : []).flatMap((m) => m.messageIds)
        );
        const standalone = pending.filter((entry) => !inlineIds.has(entry.ui.id));
        for (const entry of standalone) {
          accumulatedMessages.push(...entry.model);
          options?.turnNew?.push(...entry.model);
        }
        return standalone;
      };

      // Accumulated UI messages for persistence. Mirrors the model accumulator
      // but in frontend-friendly UIMessage format (with parts, id, etc.).
      let accumulatedUIMessages: TUIMessage[] = [];

      const cleanIncomingMessage = (msg: TUIMessage): TUIMessage => {
        if (msg.role !== "assistant") return withoutInjectionMarkers(msg);
        const cleaned = cleanupAbortedParts(msg);
        // Markers are the agent's own; only a known assistant message keeps them.
        return accumulatedUIMessages.some((m) => m.id === msg.id)
          ? cleaned
          : withoutInjectionMarkers(cleaned);
      };

      // ── Snapshot + replay (gated on prior-state signals) ─────────────
      //
      // With `hydrateMessages` registered the customer owns history — the
      // hook fires per-turn and produces the canonical chain from their DB.
      // Skip both reads entirely: no need to load a blob the customer's
      // hook will overwrite.
      //
      // Without it, both reads are gated on `couldHavePriorState`. A fresh
      // chat (no continuation, attempt 1) can't have a snapshot OR replay
      // records by definition — `readChatSnapshot` would 404 and
      // `replaySessionOutTail` would return [], and the round-trips
      // collectively cost ~600ms on every first-message TTFC. Both reads
      // swallow errors internally; the agent stays available either way.
      const sessionIdForSnapshot = payload.sessionId ?? payload.chatId;
      const transcriptStorage: TranscriptStorage<unknown> =
        (storage as TranscriptStorage<unknown> | undefined) ??
        transcriptStorageOverride ??
        defaultStorage;
      const storageLoadContext = transcriptStorage.loadContext?.bind(transcriptStorage);
      /**
       * Who supplies the model's context each turn: the deprecated
       * `hydrateMessages` hook, the storage's `loadContext`, or (undefined)
       * the runtime's own transcript.
       */
      const loadContextHook = hydrateMessages
        ? (event: HydrateMessagesEvent<inferSchemaOut<TClientDataSchema>, TUIMessage>) =>
            hydrateMessages(event)
        : storageLoadContext
          ? (event: HydrateMessagesEvent<inferSchemaOut<TClientDataSchema>, TUIMessage>) =>
              storageLoadContext<TUIMessage>(
                { chatId: event.chatId, clientData: event.clientData },
                event
              )
          : undefined;
      let transcriptShadow: TranscriptShadow = createTranscriptShadow([]);
      let bootTranscriptState: unknown = null;
      /**
       * The channel this session answers into (see TranscriptChannelBinding). Set by a channel turn
       * whose connector defines `bind`, restored from runtime state at boot, saved on every changeset.
       */
      let sessionChannelBinding: TranscriptChannelBinding | undefined;
      const channelDownloader = channels
        ? makeChannelDownloader(channels, (connectorId) =>
            sessionChannelBinding?.connectorId === connectorId
              ? sessionChannelBinding.handle
              : undefined
          )
        : undefined;
      locals.set(chatChannelDownloadKey, channelDownloader);
      /**
       * Tool calls that already have channel controls posted. A turn that resumes with one of
       * several pending calls resolved still carries the others as pending; without this the
       * controls would be posted again, and the model's final text would lose to them. A
       * continuation worker seeds it at boot from the calls still pending in the restored
       * transcript of a channel-bound session, since the worker before it posted their controls.
       */
      const channelRenderedToolCallIds = new Set<string>();
      /** Serializes `lifecycle()` reports for the session's channel across turns. */
      const channelLifecycle = makeChannelLifecycleReporter();
      /**
       * Pending calls a channel stop resolved as stopped on this worker. A click on their old controls
       * is dropped even when the transcript was hydrated again from a store that never saw the stop.
       */
      const channelStoppedToolCallIds = new Set<string>();
      /** When the latest channel turn started, so a stop pressed before it is recognized as stale. */
      let lastChannelTurnStartedAt: number | undefined;
      /** When the latest channel turn ended, so a stop pressed while it ran is not run as a new turn. */
      let lastChannelTurnEndedAt: number | undefined;
      /** The turn reported its end state: the binding no longer marks the surface as working. */
      const clearChannelWorking = () => {
        if (!sessionChannelBinding?.working) return;
        const { working: _working, ...rest } = sessionChannelBinding;
        void _working;
        sessionChannelBinding = rest;
      };
      /** The turn's reply stream ended: the binding no longer names it for recovery. */
      const clearOpenReplyStream = () => {
        if (!sessionChannelBinding?.stream) return;
        const { stream: _stream, ...rest } = sessionChannelBinding;
        void _stream;
        sessionChannelBinding = rest;
      };
      /** Tell the bound channel the conversation is over (`chat.close()` or a close signal). */
      const reportChannelClosed = async () => {
        const binding = sessionChannelBinding;
        if (!binding) return;
        const connector = channels?.find((c) => c.id === binding.connectorId);
        await channelLifecycle.report(connector, "closed", {
          handle: binding.handle,
          bound: true,
          firstTurn: false,
        });
      };
      /** Provenance of the turn or action being processed, for the storage context. */
      let currentTurnSource: TranscriptStorageContext["source"] = "client";
      let currentTurnConnectorId: string | undefined;
      /** True once `onAction` returned `chat.turn()` for the action being processed. */
      let turnIsActionTurn = false;
      /**
       * True while the model lane holds a compaction summary, so it cannot be
       * rebuilt from the transcript and has to be persisted as state. Reset
       * wherever the lane is reconverted from the UI lane.
       */
      let laneCompacted = false;
      /** Conversational `chat.inject` messages in the lane, anchored to the transcript. */
      let laneInjections: NonNullable<TranscriptRuntimeState["injections"]> = [];
      let persistedStateSet = false;
      let bootSnapshot:
        | { messages: TUIMessage[]; lastOutEventId?: string; lastInEventId?: string }
        | undefined;
      let bootClientData: unknown = payload.metadata;
      if (parseClientData) {
        try {
          bootClientData = await parseClientData(payload.metadata);
        } catch {
          bootClientData = payload.metadata;
        }
      }

      /**
       * The `lastOutEventId` the most recent snapshot carried.
       *
       * A snapshot written outside a turn — after an action mutates history — has
       * no turn cursor of its own, and writing `undefined` there would drop the
       * resume point and make the next boot replay from further back. Retaining it
       * keeps an action's write cursor-neutral.
       */
      let lastSnapshotOutEventId: string | undefined;

      /**
       * The `lastInEventId` the most recent snapshot carried.
       *
       * A turn-start save happens after the incoming message has been handed to
       * the turn loop, so the router's live resume floor has already advanced
       * past it. Persisting that floor before the turn runs would let the next
       * boot resume past a message this run never answered, which is exactly
       * what a deferred or recovered message depends on. Turn-start carries
       * this instead.
       */
      let lastSnapshotInEventId: string | undefined;

      const storageTrigger = (trigger: string): TranscriptStorageContext["trigger"] =>
        trigger === "regenerate-message"
          ? "regenerate-message"
          : trigger === "action" || trigger === "action-turn"
            ? "action"
            : "submit-message";

      /**
       * Hand the runtime's view of the transcript to the storage as a
       * changeset: the diff against what was last saved, plus the cursors the
       * next boot resumes from. The shadow only advances when the save
       * succeeds, so a failed save is folded into the next changeset.
       */
      /** The runtime's opaque state as of the last save; carried on every changeset's transcript. */
      let transcriptState: unknown | null = null;
      let transcriptSaveChain: Promise<void> = Promise.resolve();
      const runSaveTranscript = async (opts: {
        reason: TranscriptChangeReason;
        messages: TUIMessage[];
        turn: number;
        trigger: TranscriptStorageContext["trigger"];
        clientData: unknown;
        lastOutEventId: string | undefined;
        nonFinalIds?: ReadonlySet<string>;
        skipIfUnchanged?: boolean;
        carryInCursor?: boolean;
      }) => {
        const { changes, shadow } = diffTranscript(transcriptShadow, opts.messages, {
          nonFinalIds: opts.nonFinalIds,
        });
        const throughId = opts.messages.at(-1)?.id ?? "";
        const queued = locals.get(chatBackgroundQueueKey) ?? [];
        const transcriptIds = new Set(opts.messages.map((message) => message.id));
        const markerIds = new Set(steeringMarkers(opts.messages).map((marker) => marker.id));
        const steering = [...(locals.get(chatSteeringInjectionsKey)?.values() ?? [])].filter(
          (entry) => markerIds.has(entry.id) || entry.messageIds.some((id) => transcriptIds.has(id))
        );
        const runtimeState: TranscriptRuntimeState | null =
          laneCompacted ||
          laneInjections.length > 0 ||
          queued.length > 0 ||
          steering.length > 0 ||
          sessionChannelBinding
            ? {
                v: 1,
                ...(sessionChannelBinding ? { channelBinding: sessionChannelBinding } : {}),
                ...(laneCompacted
                  ? {
                      compaction: {
                        modelMessages: accumulatedMessages,
                        throughId,
                      },
                    }
                  : {}),
                ...(laneInjections.length > 0 ? { injections: laneInjections } : {}),
                ...(queued.length > 0 ? { queued: [...queued] } : {}),
                ...(steering.length > 0 ? { steering } : {}),
              }
            : null;
        if (runtimeState !== null || persistedStateSet) {
          changes.push({ op: "state", value: runtimeState } satisfies TranscriptChange);
        }
        if (opts.skipIfUnchanged && changes.length === 0) return;
        transcriptState = runtimeState;
        const liveInCursor = chatInputRouter().resumeFloor();
        const inCursor = opts.carryInCursor
          ? lastSnapshotInEventId
          : liveInCursor !== undefined
            ? String(liveInCursor)
            : undefined;
        await transcriptStorage.save(
          {
            chatId: payload.chatId,
            clientData: opts.clientData,
            turn: opts.turn,
            trigger: opts.trigger === "action" && turnIsActionTurn ? "action-turn" : opts.trigger,
            source: currentTurnSource,
            ...(currentTurnConnectorId ? { connectorId: currentTurnConnectorId } : {}),
            runId: ctx.run.id,
            ctx,
          },
          {
            reason: opts.reason,
            changes,
            transcript: {
              entries: opts.messages.map((message) => ({
                id: message.id,
                final: !shadow.nonFinal.has(message.id),
                message,
              })),
              state: transcriptState,
            },
            cursors: {
              lastOutEventId: opts.lastOutEventId,
              lastInEventId: inCursor,
            },
          }
        );
        transcriptShadow = shadow;
        lastSnapshotInEventId = inCursor;
        persistedStateSet = runtimeState !== null;
      };

      /**
       * Serialise every save onto one chain. `runSaveTranscript` derives its
       * changeset from `transcriptShadow` and only advances it once the write
       * lands, so two overlapping saves would diff against stale state. The
       * message list is copied on the way in because the accumulator keeps
       * mutating while a queued save waits its turn. A rejection is handed to
       * the caller but never poisons the chain.
       */
      const saveTranscript = (opts: Parameters<typeof runSaveTranscript>[0]): Promise<void> => {
        const queued = { ...opts, messages: [...opts.messages] };
        const run = () => runSaveTranscript(queued);
        const next = transcriptSaveChain.then(run, run);
        transcriptSaveChain = next.then(
          () => undefined,
          () => undefined
        );
        return next;
      };

      /**
       * Persist the accumulator outside a turn.
       *
       * An action is not a turn, so it never reaches the turn-complete path where
       * the transcript is normally saved, but a `chat.history` mutation changes
       * the conversation and has to survive the run ending.
       *
       * Cursor-neutral: an action has no turn cursor of its own, and writing
       * `undefined` would drop the resume point the last turn established and make
       * the next boot replay from further back.
       */
      const writeSnapshotOutsideTurn = async (
        reason: string,
        turnContext: { turn: number; clientData: unknown }
      ) => {
        if (hydrateMessages) return;
        try {
          await tracer.startActiveSpan(
            "snapshot.write",
            async () => {
              await saveTranscript({
                reason: "action",
                messages: accumulatedUIMessages,
                turn: turnContext.turn,
                trigger: "action",
                clientData: turnContext.clientData,
                lastOutEventId: lastSnapshotOutEventId,
              });
            },
            {
              attributes: {
                [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onStart",
                [SemanticInternalAttributes.COLLAPSED]: true,
                "chat.snapshot.reason": reason,
                "chat.messages.count": accumulatedUIMessages.length,
              },
            }
          );
        } catch (error) {
          logger.warn(
            "chat.agent: snapshot write outside a turn failed; the change may not survive a continuation",
            {
              error: error instanceof Error ? error.message : String(error),
              sessionId: sessionIdForSnapshot,
              reason,
            }
          );
        }
      };
      let replayedSettled: TUIMessage[] = [];
      let replayedPartial: TUIMessage | undefined;
      let replayedPartialRaw: TUIMessage | undefined;
      let replayedHandover: { steps: number; answeredId?: string } | undefined;
      /** The id of the message a resumed handed-over turn answers, for a second handover. */
      let resumedAnsweredId: string | undefined;
      /** The turn the previous run handed over mid-reply, queued to continue first. */
      let resumedHandoverPayload:
        | ChatTaskWirePayload<TUIMessage, inferSchemaIn<TClientDataSchema>>
        | undefined;
      let replayedInTail: { message: TUIMessage; metadata: unknown; seqNum: number }[] = [];
      // Channel deliveries on the same tail. They are not "messages" for the recovery hooks, but
      // they are turns the predecessor owed, and they have to dispatch in seq order with the rest.
      let replayedChannelInTail: ReplayedChannelEvent[] = [];
      let replayedInStops: number[] = [];
      let replayedInLastSeq: number | undefined;
      /**
       * A stop sent while the turn was being handed over: on the tail after the
       * message the turn answers, or live before the continued turn starts. The
       * continued turn then ends where the previous run left the reply.
       */
      let resumedHandoverStopped = false;
      let resumedHandoverStopSub: { off: () => void } | undefined;
      // Wire payloads to dispatch as turns before the regular session.in
      // pump kicks in. Populated by `onRecoveryBoot.recoveredTurns` (or its
      // default, `inFlightUsers`). The turn-loop checks this queue ahead of
      // `messagesInput.waitWithIdleTimeout` so recovered turns fire first.
      const bootInjectedQueue: ChatTaskWirePayload<TUIMessage, inferSchemaIn<TClientDataSchema>>[] =
        [];
      const recoveredSeqByPayload = new WeakMap<
        ChatTaskWirePayload<TUIMessage, inferSchemaIn<TClientDataSchema>>,
        number
      >();
      const dispatchBootInjected = (): ChatTaskWirePayload<
        TUIMessage,
        inferSchemaIn<TClientDataSchema>
      > => bootInjectedQueue.shift()!;
      const settleRecoveredTurn = (
        wirePayload: ChatTaskWirePayload<TUIMessage, inferSchemaIn<TClientDataSchema>>
      ) => {
        const settledSeq = recoveredSeqByPayload.get(wirePayload);
        if (settledSeq !== undefined) chatInputRouter().settleRecovered(settledSeq);
      };
      const couldHavePriorState = payload.continuation === true || ctx.attempt.number > 1;

      // `.in` resume cursor, computed at most once per boot. The boot
      // block below resolves it (snapshot field or records scan) and the
      // resume-cursor block reuses it instead of re-scanning.
      let bootInCursor: number | undefined;
      let bootInCursorResolved = false;

      if (couldHavePriorState) {
        // Single parent span for the whole boot read phase — snapshot
        // read, session.out replay, session.in replay. Per-phase timing
        // + result counts are attributes on the span.
        await tracer.startActiveSpan(
          "chat.boot",
          async (bootSpan) => {
            // snapshot read
            const snapStart = Date.now();
            try {
              const loaded = hydrateMessages
                ? undefined
                : await transcriptStorage.load<TUIMessage>({
                    chatId: payload.chatId,
                    clientData: bootClientData,
                  });
              if (loaded) {
                transcriptShadow = createTranscriptShadow(
                  loaded.messages,
                  new Set(loaded.nonFinalIds ?? [])
                );
                bootTranscriptState = loaded.state;
                transcriptState = loaded.state ?? null;
                persistedStateSet = loaded.state !== null && loaded.state !== undefined;
                bootSnapshot = {
                  messages: loaded.messages,
                  lastOutEventId: loaded.cursors?.lastOutEventId,
                  lastInEventId: loaded.cursors?.lastInEventId,
                };
              }
            } catch (error) {
              logger.warn("chat.agent: transcript load failed; continuing from the stream tail", {
                error: error instanceof Error ? error.message : String(error),
                sessionId: sessionIdForSnapshot,
              });
            }
            bootSpan.setAttribute("chat.boot.snapshot.durationMs", Date.now() - snapStart);
            bootSpan.setAttribute(
              "chat.boot.snapshot.present",
              bootSnapshot !== undefined &&
                (bootSnapshot.messages.length > 0 || bootSnapshot.lastOutEventId !== undefined)
            );
            bootSpan.setAttribute(
              "chat.boot.snapshot.messageCount",
              bootSnapshot?.messages?.length ?? 0
            );

            // Seed the trim chain from the snapshot's `lastOutEventId` (the SSE
            // id of the previous turn's `turn-complete` control record). The
            // first turn-complete this worker writes will then trim back to it.
            // Without seeding, the new worker would emit no trim on its first
            // turn (chain self-bootstraps from turn 2), so this is purely an
            // optimization to keep continuation runs bounded from the first turn.
            lastSnapshotOutEventId = bootSnapshot?.lastOutEventId;
            lastSnapshotInEventId = bootSnapshot?.lastInEventId;

            if (bootSnapshot?.lastOutEventId !== undefined) {
              const seeded = Number.parseInt(bootSnapshot.lastOutEventId, 10);
              if (Number.isFinite(seeded)) {
                const slot = locals.get(lastTurnCompleteSeqNumKey);
                if (slot) slot.value = seeded;
              }
            }

            // The `.out` replay and the `.in` cursor + tail read are
            // independent (both depend only on the snapshot) — run them
            // concurrently. Each phase keeps its own catch + duration
            // attribute.
            /** Set when the API didn't answer the `.in` reads, retries included. */
            let inReplayUnavailable: unknown;
            const replayOutPhase = async () => {
              const replayOutStart = Date.now();
              try {
                const replayResult = await retryWhileApiUnavailable(
                  "chat.agent: session.out replay",
                  () =>
                    replaySessionOutTail<TUIMessage>(sessionIdForSnapshot, {
                      lastEventId: bootSnapshot?.lastOutEventId,
                    })
                );
                replayedSettled = replayResult.settled;
                replayedPartial = replayResult.partial;
                replayedPartialRaw = replayResult.partialRaw;
                replayedHandover = replayResult.handover;
              } catch (error) {
                // Without `.out` the run can't tell a reply handed over mid-turn from a finished
                // one, and would answer its message again from the first step: fail the boot.
                if (isApiUnavailable(error)) throw error;
                logger.warn("chat.agent: session.out replay failed; using snapshot only", {
                  error: error instanceof Error ? error.message : String(error),
                  sessionId: sessionIdForSnapshot,
                });
              }
              bootSpan.setAttribute("chat.boot.replay.out.durationMs", Date.now() - replayOutStart);
              bootSpan.setAttribute("chat.boot.replay.out.settledCount", replayedSettled.length);
              bootSpan.setAttribute(
                "chat.boot.replay.out.partialPresent",
                replayedPartial !== undefined
              );
            };

            // session.in tail read
            //
            // session.in carries the user-side of the conversation
            // (ChatInputChunk records). On a continuation boot we read past
            // the last turn-complete's `session-in-event-id` header so any
            // user message the dead predecessor hadn't acknowledged surfaces
            // here. Without this read, in-flight user messages would only be
            // visible via the live SSE subscription — by which point they
            // would arrive AFTER the partial-assistant orphan and look like
            // brand-new turns to the model, producing inverted chains.
            //
            // The cursor comes from the snapshot when present (written
            // there since `lastInEventId` was added) — otherwise from a
            // records scan of `.out`'s latest turn-complete header.
            const replayInPhase = async () => {
              const replayInStart = Date.now();
              const snapshotInCursor =
                bootSnapshot?.lastInEventId !== undefined
                  ? Number.parseInt(bootSnapshot.lastInEventId, 10)
                  : undefined;
              if (snapshotInCursor !== undefined && Number.isFinite(snapshotInCursor)) {
                bootInCursor = snapshotInCursor;
                bootInCursorResolved = true;
              } else {
                try {
                  bootInCursor = await retryWhileApiUnavailable(
                    "chat.agent: session.in cursor scan",
                    () => findLatestSessionInCursor(payload.chatId)
                  );
                  bootInCursorResolved = true;
                } catch (error) {
                  // Transient scan failure: leave unresolved so the
                  // resume-cursor block below retries the lookup.
                  bootInCursor = undefined;
                  if (isApiUnavailable(error)) inReplayUnavailable = error;
                }
              }
              bootSpan.setAttribute(
                "chat.boot.replay.in.cursorFromSnapshot",
                snapshotInCursor !== undefined
              );
              try {
                const tail = await retryWhileApiUnavailable("chat.agent: session.in replay", () =>
                  replaySessionInTailWithChannels<TUIMessage>(payload.chatId, {
                    lastEventId: bootInCursor !== undefined ? String(bootInCursor) : undefined,
                  })
                );
                replayedInTail = tail.messages;
                replayedChannelInTail = tail.channelEvents;
                replayedInStops = tail.stops;
                replayedInLastSeq = tail.lastSeqNum;
              } catch (error) {
                if (isApiUnavailable(error)) inReplayUnavailable = error;
                logger.warn(
                  "chat.agent: session.in replay failed; in-flight users may not be recovered",
                  { error: error instanceof Error ? error.message : String(error) }
                );
              }
              bootSpan.setAttribute("chat.boot.replay.in.durationMs", Date.now() - replayInStart);
              bootSpan.setAttribute("chat.boot.replay.in.userCount", replayedInTail.length);
            };

            await Promise.all([replayOutPhase(), replayInPhase()]);
            // A handed-over turn's message and the replies after it are found on `.in`: booting
            // without it would answer messages again.
            if (replayedHandover !== undefined && inReplayUnavailable !== undefined) {
              throw inReplayUnavailable;
            }
          },
          {
            attributes: {
              [SemanticInternalAttributes.STYLE_ICON]: "tabler-rotate-clockwise",
              [SemanticInternalAttributes.COLLAPSED]: true,
              "chat.id": payload.chatId,
              "chat.continuation": payload.continuation ?? false,
              "chat.attempt": ctx.attempt.number,
            },
          }
        );
      }

      // ── session.in router ──────────────────────────────────────────
      //
      const recoveredSeqNums = [
        ...replayedInTail.map((r) => r.seqNum),
        ...replayedChannelInTail.map((r) => r.seqNum),
      ];

      // A boot that may continue a handed-over turn listens for a stop from the moment the router
      // attaches: one arriving before the continued turn has a stop controller reaches nobody.
      if (replayedHandover !== undefined) {
        resumedHandoverStopSub = chatInputRouter().on(CHAT_ROUTE_STOP, () => {
          resumedHandoverStopped = true;
        });
      }
      await installChatInputRouter(payload.chatId, {
        fallbackResumeFrom: bootInCursorResolved ? bootInCursor : undefined,
        recoveredSeqNums,
        resuming: Boolean(payload.continuation) || ctx.attempt.number > 1,
        replayWindowEnd: replayedInLastSeq,
      });

      // ── Recovery boot + chain reconstruction ────────────────────────
      {
        const settledMessages = mergeByIdReplaceWins<TUIMessage>(
          (bootSnapshot?.messages as TUIMessage[]) ?? [],
          replayedSettled
        );
        const inFlightUsers = replayedInTail.map((r) => r.message);
        const partialAssistant = replayedPartial;
        // Fire the hook only when there's a partial assistant — the
        // mid-stream-died signal. In-flight users alone (no partial)
        // cover graceful exits like `chat.requestUpgrade()` where the
        // predecessor chose to end before processing the message;
        // those route through the normal continuation-wait path.
        const hasRecoveredState = partialAssistant !== undefined;
        // The previous run stopped at a step boundary and handed its turn over.
        // The reply so far is whole (every step in it finished), so this run
        // continues it under the same message id: no recovery hook, and the
        // message it answers is not dispatched as a new turn.
        const handedOver =
          couldHavePriorState && partialAssistant !== undefined && replayedHandover !== undefined;

        if (couldHavePriorState && hasRecoveredState) {
          locals.set(chatChannelRecoveryPendingKey, { value: true });
        }

        let hookChain: TUIMessage[] | undefined;
        let hookRecoveredTurns: TUIMessage[] | undefined;
        let hookBeforeBoot: (() => Promise<void>) | undefined;
        if (couldHavePriorState && hasRecoveredState && !handedOver && onRecoveryBoot) {
          // Extract from the RAW partial (pre-cleanup). `cleanupAbortedParts`
          // strips exactly the input-streaming / input-available tool parts
          // we want to surface here, so the cleaned `partialAssistant` would
          // always report zero pending tool calls.
          const pendingToolCalls = extractPendingToolCallsFromPartial(replayedPartialRaw);
          const previousRunIdForHook = previousRunId ?? "";
          let hookResult: RecoveryBootResult<TUIMessage> | void = undefined;
          const { writer: hookWriter, flush: hookFlush } = createLazyChatWriter();
          try {
            hookResult = await tracer.startActiveSpan(
              "onRecoveryBoot()",
              async () =>
                onRecoveryBoot({
                  ctx,
                  chatId: payload.chatId,
                  runId: ctx.run.id,
                  previousRunId: previousRunIdForHook,
                  cause: "unknown",
                  settledMessages,
                  inFlightUsers,
                  partialAssistant,
                  pendingToolCalls,
                  writer: hookWriter,
                }),
              {
                attributes: {
                  [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onStart",
                  [SemanticInternalAttributes.COLLAPSED]: true,
                  "chat.id": payload.chatId,
                },
              }
            );
          } catch (error) {
            logger.warn("chat.agent: onRecoveryBoot threw; using defaults", {
              error: error instanceof Error ? error.message : String(error),
              chatId: payload.chatId,
            });
          }
          // Flush any chunks the hook wrote so they land on session.out
          // BEFORE the first recovered turn fires.
          try {
            await hookFlush();
          } catch (error) {
            logger.warn("chat.agent: onRecoveryBoot writer flush failed", {
              error: error instanceof Error ? error.message : String(error),
            });
          }
          if (hookResult && typeof hookResult === "object") {
            if (Array.isArray(hookResult.chain)) hookChain = hookResult.chain;
            if (Array.isArray(hookResult.recoveredTurns))
              hookRecoveredTurns = hookResult.recoveredTurns;
            if (typeof hookResult.beforeBoot === "function") hookBeforeBoot = hookResult.beforeBoot;
          }
        }

        // Default: splice partial + the user it was answering into the chain
        // so follow-ups like "keep going" still have context, and re-dispatch
        // the users that arrived after it.
        //
        // The splice needs a follow-up user to answer — it consumes
        // `inFlightUsers[0]` into the chain instead of dispatching it. With
        // exactly ONE in-flight user (the plain OOM / crash-mid-answer case)
        // there is nothing left to dispatch, so splicing would strand that
        // user unanswered and idle the run. Require `length > 1` on both
        // branches: at n=1 the orphan partial is dropped and the interrupted
        // user is re-dispatched as a fresh turn instead.
        let seedChain: TUIMessage[];
        let recoveredEntries: { message: TUIMessage; seqNum: number | undefined }[];
        // The orphan-partial splice pairs the partial assistant with the oldest unprocessed record,
        // which only makes sense when that record is the browser message it was answering. When a
        // channel delivery is older than every browser message, the partial belongs to it instead, and
        // splicing the first browser message ahead of it would reorder the conversation.
        const oldestTailSeq = Math.min(
          ...replayedInTail.map((r) => r.seqNum),
          ...replayedChannelInTail.map((r) => r.seqNum)
        );
        const partialFollowsBrowserMessage =
          partialAssistant !== undefined &&
          inFlightUsers.length > 1 &&
          inFlightUsers[0]!.role === "user" &&
          (replayedChannelInTail.length === 0 || replayedInTail[0]?.seqNum === oldestTailSeq);
        // On a handover the answered message is the head of the `.in` tail, unless
        // the turn-start transcript already ends on a different user message
        // (the message came in the run's payload and never was on `.in`).
        const lastSettled = settledMessages.at(-1);
        const markedAnswered = replayedHandover?.answeredId;
        const tailHoldsAnswered =
          handedOver &&
          inFlightUsers.length > 0 &&
          (markedAnswered
            ? inFlightUsers[0]!.id === markedAnswered
            : lastSettled?.role !== "user" || lastSettled.id === inFlightUsers[0]!.id);
        if (handedOver) {
          resumedAnsweredId =
            markedAnswered ??
            (tailHoldsAnswered
              ? inFlightUsers[0]!.id
              : lastSettled?.role === "user"
                ? lastSettled.id
                : undefined);
        }
        // Messages the previous run already injected into the reply (its markers name them) are
        // part of it: they go in the chain, where the marker renders them for the model, and are
        // neither answered nor offered again.
        const injectedIntoReply = new Set(
          handedOver ? steeringMarkers([partialAssistant!]).flatMap((m) => m.messageIds) : []
        );
        const tailAfterAnswered = replayedInTail.slice(tailHoldsAnswered ? 1 : 0);
        if (handedOver) {
          seedChain = mergeByIdReplaceWins<TUIMessage>(settledMessages, [
            ...(tailHoldsAnswered ? [inFlightUsers[0]!] : []),
            ...tailAfterAnswered
              .filter((r) => injectedIntoReply.has(r.message.id))
              .map((r) => r.message),
            partialAssistant!,
          ]);
        } else if (hookChain !== undefined) {
          seedChain = hookChain;
        } else if (partialFollowsBrowserMessage) {
          seedChain = [...settledMessages, inFlightUsers[0]!, partialAssistant];
        } else {
          seedChain = settledMessages;
        }
        if (handedOver) {
          recoveredEntries = tailAfterAnswered
            .filter((r) => !injectedIntoReply.has(r.message.id))
            .map((r) => ({ message: r.message, seqNum: r.seqNum }));
        } else if (hookRecoveredTurns !== undefined) {
          const seqNumsByRecoveredId = new Map<string, number[]>();
          for (const entry of replayedInTail) {
            const existing = seqNumsByRecoveredId.get(entry.message.id);
            if (existing) existing.push(entry.seqNum);
            else seqNumsByRecoveredId.set(entry.message.id, [entry.seqNum]);
          }
          recoveredEntries = hookRecoveredTurns.map((message) => ({
            message,
            seqNum: seqNumsByRecoveredId.get(message.id)?.shift(),
          }));
        } else if (partialFollowsBrowserMessage) {
          recoveredEntries = replayedInTail
            .slice(1)
            .map((r) => ({ message: r.message, seqNum: r.seqNum }));
        } else {
          recoveredEntries = replayedInTail.map((r) => ({ message: r.message, seqNum: r.seqNum }));
        }
        // `beforeBoot` errors bubble — the customer opted into blocking
        // persistence and a failure there should fail the run rather than
        // dispatch recovered turns against half-persisted state.
        if (hookBeforeBoot) {
          await hookBeforeBoot();
        }

        // Synthesize wire payloads for each recoveredTurn. The turn-loop
        // pops these ahead of `messagesInput.waitWithIdleTimeout` so they
        // dispatch as normal turns with the existing hook stack.
        //
        // Per-record metadata preservation: each session.in record
        // carries its own `payload.metadata` (the transport sets it at
        // send time). Look up the original by message id so a recovered
        // turn dispatches with the metadata its writer actually sent.
        // Fall back to the boot payload's metadata for hook-synthesized
        // messages (customer returned a recoveredTurn with no matching
        // session.in record).
        //
        // OOM-retry dedup: if `payload.message` is the same user message
        // the queue is about to redispatch (the wire payload survives
        // across attempts, but session.in records it once), the wire
        // payload already runs turn 0 — drop the duplicate from the queue
        // so we don't fire the same turn twice.
        const wireMessageId = (payload.message as { id?: string } | undefined)?.id;
        const metadataById = new Map<string, unknown>();
        for (const entry of replayedInTail) {
          metadataById.set(entry.message.id, entry.metadata);
        }
        const dispatchedRecoveredSeqs = new Set<number>();
        const toInject: Array<{
          injectedPayload: ChatTaskWirePayload<TUIMessage, inferSchemaIn<TClientDataSchema>>;
          seqNum: number | undefined;
        }> = [];
        for (const { message: msg, seqNum } of recoveredEntries) {
          if (wireMessageId && msg.id === wireMessageId) continue;
          const recoveredMetadata = metadataById.has(msg.id)
            ? metadataById.get(msg.id)
            : payload.metadata;
          const injectedPayload = {
            chatId: payload.chatId,
            sessionId: payload.sessionId,
            metadata: recoveredMetadata,
            trigger: "submit-message",
            message: msg,
            messageId: msg.id,
            continuation: payload.continuation,
            previousRunId: payload.previousRunId,
          } as ChatTaskWirePayload<TUIMessage, inferSchemaIn<TClientDataSchema>>;
          toInject.push({ injectedPayload, seqNum });
        }
        // Channel deliveries the predecessor never processed dispatch too, interleaved with the
        // browser messages by seq_num so a Slack message that arrived before a browser message
        // still runs before it. A delivery the boot payload itself carries is not queued twice.
        const wireDeliveryId = (payload as { channelEvent?: { deliveryId?: string } }).channelEvent
          ?.deliveryId;
        for (const entry of replayedChannelInTail) {
          const entryDeliveryId = (entry.channelEvent as { deliveryId?: string }).deliveryId;
          if (wireDeliveryId && entryDeliveryId === wireDeliveryId) continue;
          const injectedPayload = {
            chatId: payload.chatId,
            sessionId: payload.sessionId,
            metadata: entry.metadata ?? payload.metadata,
            trigger: "submit-message",
            channelEvent: entry.channelEvent,
            continuation: payload.continuation,
            previousRunId: payload.previousRunId,
          } as ChatTaskWirePayload<TUIMessage, inferSchemaIn<TClientDataSchema>>;
          toInject.push({ injectedPayload, seqNum: entry.seqNum });
        }
        toInject.sort((a, b) => (a.seqNum ?? Infinity) - (b.seqNum ?? Infinity));
        if (handedOver) {
          // The handed-over turn continues before anything that arrived after it.
          // It carries no message: the one it answers is already in the chain.
          const answered = tailHoldsAnswered ? replayedInTail[0]! : undefined;
          resumedHandoverPayload = {
            chatId: payload.chatId,
            sessionId: payload.sessionId,
            metadata: answered ? answered.metadata : payload.metadata,
            trigger: "submit-message",
            continuation: payload.continuation,
            previousRunId: payload.previousRunId,
          } as ChatTaskWirePayload<TUIMessage, inferSchemaIn<TClientDataSchema>>;
          bootInjectedQueue.push(resumedHandoverPayload);
          if (answered) {
            recoveredSeqByPayload.set(resumedHandoverPayload, answered.seqNum);
            dispatchedRecoveredSeqs.add(answered.seqNum);
          }
          if (stoppedDuringHandover(replayedInStops, answered?.seqNum)) {
            resumedHandoverStopped = true;
          }
        } else {
          resumedHandoverStopSub?.off();
          resumedHandoverStopSub = undefined;
        }
        for (const { injectedPayload, seqNum } of toInject) {
          bootInjectedQueue.push(injectedPayload);
          if (seqNum !== undefined) {
            recoveredSeqByPayload.set(injectedPayload, seqNum);
            chatPayloadArrived(injectedPayload, seqNum);
            dispatchedRecoveredSeqs.add(seqNum);
          }
        }
        for (const entry of [...replayedInTail, ...replayedChannelInTail]) {
          if (!dispatchedRecoveredSeqs.has(entry.seqNum)) {
            chatInputRouter().settleRecovered(entry.seqNum);
          }
        }

        accumulatedUIMessages = seedChain;

        // ── Head-start bootstrap ─────────────────────────────────────
        //
        // The very-first turn of a head-start handover has no snapshot
        // (it doesn't exist yet) and no `session.out` history (the run
        // just woke up). The customer's HTTP route handler ships full
        // UIMessage history via `headStartMessages` — that's the only
        // path where wire-borne UIMessage[] still seeds the accumulator,
        // and it's safe because the route handler isn't subject to the
        // `/in/append` 512 KiB cap.
        if (
          !loadContextHook &&
          accumulatedUIMessages.length === 0 &&
          payload.trigger === "handover-prepare" &&
          Array.isArray(payload.headStartMessages) &&
          payload.headStartMessages.length > 0
        ) {
          accumulatedUIMessages = [...(payload.headStartMessages as TUIMessage[])];
        }

        if (accumulatedUIMessages.length > 0) {
          // Resolve a function-form `tools` with the run/continuation payload's
          // clientData so this conversion of the restored history applies each
          // tool's toModelOutput (static tools were already seeded above). This
          // only re-renders saved history, so it fails open: a resolver hiccup
          // logs and converts without tools rather than blocking the resume.
          // Per-turn resolveTurnTools still fails closed for live turns.
          if (typeof toolsOption === "function") {
            try {
              await resolveTurnTools({
                chatId: payload.chatId,
                turn: 0,
                continuation: payload.continuation ?? false,
                clientData: parseClientData
                  ? await parseClientData(payload.metadata)
                  : payload.metadata,
              });
            } catch (error) {
              logger.warn(
                "chat.agent: tools() resolver threw at boot; restored history converted without toModelOutput",
                { error: error instanceof Error ? error.message : String(error) }
              );
            }
          }
          try {
            const bootRuntimeState = parseTranscriptRuntimeState(bootTranscriptState);
            locals.set(
              chatSteeringInjectionsKey,
              new Map((bootRuntimeState?.steering ?? []).map((entry) => [entry.id, entry]))
            );
            locals.set(chatCurrentUIMessagesKey, accumulatedUIMessages);
            const restored = await restoreModelLane(
              accumulatedUIMessages,
              bootRuntimeState,
              (messages) => toModelMessages(messages)
            );
            accumulatedMessages = restored.messages;
            laneCompacted = restored.compacted;
            laneInjections = restored.injections;
            sessionChannelBinding = bootRuntimeState?.channelBinding;
            const interruptedStream = sessionChannelBinding?.stream;
            if (interruptedStream && sessionChannelBinding) {
              const binding = sessionChannelBinding;
              const connector = channels?.find((c) => c.id === binding.connectorId);
              clearOpenReplyStream();
              if (connector?.endInterruptedStream) {
                try {
                  await connector.endInterruptedStream(interruptedStream, {
                    handle: binding.handle,
                    bound: true,
                  });
                } catch (error) {
                  logger.warn("chat.agent: ending the interrupted reply stream failed", { error });
                }
              }
            }
            if (sessionChannelBinding?.working) {
              const binding = sessionChannelBinding;
              clearChannelWorking();
              await channelLifecycle.report(
                channels?.find((c) => c.id === binding.connectorId),
                "idle",
                { handle: binding.handle, bound: true, firstTurn: false }
              );
            }
            if (sessionChannelBinding) {
              for (const message of accumulatedUIMessages) {
                if (message.role !== "assistant") continue;
                for (const call of pendingToolCallsInMessage(message)) {
                  channelRenderedToolCallIds.add(call.toolCallId);
                }
              }
            }
            if (bootRuntimeState?.queued && bootRuntimeState.queued.length > 0) {
              locals.set(chatBackgroundQueueKey, [
                ...(locals.get(chatBackgroundQueueKey) ?? []),
                ...bootRuntimeState.queued,
              ]);
            }
          } catch (error) {
            logger.warn("chat.agent: toModelMessages failed at boot; starting empty", {
              error: error instanceof Error ? error.message : String(error),
              sessionId: sessionIdForSnapshot,
            });
            accumulatedMessages = [];
          }
        }

        // Make the seeded UI accumulator visible to `chat.history.*`
        // before any hook (`onChatStart`, `onTurnStart`, etc.) fires.
        locals.set(chatCurrentUIMessagesKey, accumulatedUIMessages);
      }

      locals.set(chatAgentManagedConfigKey, {
        registry: promptRegistry,
        system: agentSystem,
        cacheControl: agentCacheControl,
        systemProviderOptions: agentSystemProviderOptions,
      });

      // Token usage tracking across turns
      let previousTurnUsage: LanguageModelUsage | undefined;
      let cumulativeUsage: LanguageModelUsage = emptyUsage();

      // Mutable reference to the current turn's stop controller so the
      // stop input stream listener (registered once) can abort the right turn.
      let currentStopController: AbortController | undefined;

      // Stop-input subscription is registered AFTER preload's wait resolves
      // (see the post-preload block below). Registering it earlier would
      // cause it to drain any session.in records buffered before the runtime
      // started — including the customer's first user message arriving on
      // `kind: "message"`. The persistent-listener semantics of session.in
      // pop the buffer when a handler attaches; the stop listener filters
      // out anything that isn't `kind: "stop"` and silently swallows the
      // user message instead of leaving it for `messagesInput.waitWithIdleTimeout`
      // to pick up.
      let stopSub: { off: () => void } | undefined;

      try {
        // ── onBoot — fires once per fresh worker process picking up the chat.
        //
        // Runs BEFORE `onPreload`, `onChatStart`, the continuation-wait
        // branch, and any turn. This is the hook customers use to do
        // per-process setup that has to repeat for every boot (initial
        // run, preloaded run, AND reactive continuation): `chat.local`
        // initialization, opening per-process resources, re-hydrating
        // customer state from their DB on continuation.
        //
        // `onChatStart` is once-per-chat (`!couldHavePriorState` gate);
        // when the prior run dies and a fresh worker boots, `onChatStart`
        // does NOT fire — which is why customers initializing
        // `chat.local` only in `onChatStart` previously crashed in
        // `run()` on continuation. `onBoot` fills that gap.
        if (onBoot) {
          const bootClientData = (
            parseClientData ? await parseClientData(payload.metadata) : payload.metadata
          ) as inferSchemaOut<TClientDataSchema>;

          let bootAccessToken = "";
          const bootRunId = ctx.run.id;
          if (bootRunId) {
            try {
              bootAccessToken = await auth.createPublicToken({
                scopes: {
                  read: {
                    runs: bootRunId,
                    sessions: payload.chatId,
                  },
                  write: {
                    inputStreams: bootRunId,
                    sessions: payload.chatId,
                  },
                },
                expirationTime: chatAccessTokenTTL,
              });
            } catch {
              // Token mint is best-effort — customers can re-mint from
              // their own backend if they need one.
            }
          }

          await tracer.startActiveSpan(
            "onBoot()",
            async () => {
              await onBoot({
                ctx,
                chatId: payload.chatId,
                runId: bootRunId,
                chatAccessToken: bootAccessToken,
                clientData: bootClientData,
                continuation,
                previousRunId,
                preloaded,
              });
            },
            {
              attributes: {
                [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onStart",
                [SemanticInternalAttributes.COLLAPSED]: true,
                "chat.id": payload.chatId,
                "chat.continuation": continuation,
                "chat.preloaded": preloaded,
              },
            }
          );
        }

        /**
         * A retry (e.g. OOM) or continuation whose boot recovery restored an
         * in-flight `.in` message dispatches it as the first turn. The recovery
         * block already advanced the `.in` cursor past the recovered message,
         * so the preload wait below would otherwise strand it (the run would
         * sit waiting for a "first message" that already arrived). `onPreload`
         * is a one-time start-of-run hook and is deliberately not re-run on a
         * recovered/continuation turn.
         */
        let dispatchedRecoveredFirstTurn = false;
        if (preloaded && bootInjectedQueue.length > 0) {
          currentWirePayload = dispatchBootInjected();
          dispatchedRecoveredFirstTurn = true;
        }

        // Handle preloaded runs — fire onPreload, then wait for the first real message
        if (preloaded && !dispatchedRecoveredFirstTurn) {
          if (activeSpan) {
            activeSpan.setAttribute("chat.preloaded", true);
          }

          const currentRunId = ctx.run.id;
          let preloadAccessToken = "";
          if (currentRunId) {
            try {
              preloadAccessToken = await auth.createPublicToken({
                scopes: {
                  read: {
                    runs: currentRunId,
                    sessions: payload.chatId,
                  },
                  write: {
                    inputStreams: currentRunId,
                    sessions: payload.chatId,
                  },
                },
                expirationTime: chatAccessTokenTTL,
              });
            } catch {
              // Token creation failed
            }
          }

          // Parse client data for the preload hook
          const preloadClientData = (
            parseClientData ? await parseClientData(payload.metadata) : payload.metadata
          ) as inferSchemaOut<TClientDataSchema>;

          // Fire onPreload hook
          if (onPreload) {
            await tracer.startActiveSpan(
              "onPreload()",
              async () => {
                await withChatWriter(async (writer) => {
                  await onPreload({
                    ctx,
                    chatId: payload.chatId,
                    runId: currentRunId,
                    chatAccessToken: preloadAccessToken,
                    clientData: preloadClientData,
                    writer,
                  });
                });
              },
              {
                attributes: {
                  [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onStart",
                  [SemanticInternalAttributes.COLLAPSED]: true,
                  "chat.id": payload.chatId,
                  "chat.preloaded": true,
                },
              }
            );
          }

          // Wait for the first real message — task-level idle settings win over
          // `transport.preload(..., { idleTimeoutInSeconds })` / wire payload so
          // `chat.agent({ idleTimeoutInSeconds, preloadIdleTimeoutInSeconds })` is authoritative.
          const effectivePreloadIdleTimeout =
            preloadIdleTimeoutInSeconds ?? idleTimeoutInSeconds ?? payload.idleTimeoutInSeconds;

          const effectivePreloadTimeout =
            (metadata.get(TURN_TIMEOUT_METADATA_KEY) as string | undefined) ??
            preloadTimeout ??
            turnTimeout;

          const preloadResult = await messagesInput.waitWithIdleTimeout({
            idleTimeoutInSeconds: effectivePreloadIdleTimeout,
            timeout: effectivePreloadTimeout,
            spanName: "first message",
            skipSuspend: exitAfterPreloadIdle,
            onSuspend: onChatSuspend
              ? async () => {
                  await tracer.startActiveSpan(
                    "onChatSuspend()",
                    async () => {
                      await onChatSuspend({
                        phase: "preload",
                        ctx,
                        chatId: payload.chatId,
                        runId: currentRunId,
                        clientData: preloadClientData,
                      });
                    },
                    {
                      attributes: {
                        [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onComplete",
                        [SemanticInternalAttributes.COLLAPSED]: true,
                        "chat.id": payload.chatId,
                        "chat.suspend.phase": "preload",
                      },
                    }
                  );
                }
              : undefined,
            onResume: onChatResume
              ? async () => {
                  await tracer.startActiveSpan(
                    "onChatResume()",
                    async () => {
                      await onChatResume({
                        phase: "preload",
                        ctx,
                        chatId: payload.chatId,
                        runId: currentRunId,
                        clientData: preloadClientData,
                      });
                    },
                    {
                      attributes: {
                        [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onStart",
                        [SemanticInternalAttributes.COLLAPSED]: true,
                        "chat.id": payload.chatId,
                        "chat.resume.phase": "preload",
                      },
                    }
                  );
                }
              : undefined,
          });

          if (!preloadResult.ok) {
            return; // Timed out waiting for first message — end run
          }

          let firstMessage = preloadResult.output;

          currentWirePayload = firstMessage as ChatTaskWirePayload<
            TUIMessage,
            inferSchemaIn<TClientDataSchema>
          >;

          // Close signal during preload — exit before first turn
          if (currentWirePayload.trigger === "close") {
            return;
          }
        }

        // Listen for stop signals for the rest of the run. Registered AFTER
        // the preload wait resolves (or skipped immediately for non-preload
        // triggers) so the persistent-listener semantics on session.in
        // don't drain the buffered user message before
        // `messagesInput.waitWithIdleTimeout` can pick it up. A stop signal
        // that lands during the preload window is dropped — acceptable, the
        // customer can't reasonably stop a chat that hasn't started.
        stopSub = stopInput.on((data) => {
          currentStopController?.abort(data?.message || "stopped");
        });

        // Handle handover-prepare runs — wait on session.in for the
        // customer's `chat.handover` route handler to either hand off
        // mid-turn (tool calls) or signal pure-text completion.
        if (payload.trigger === "handover-prepare") {
          if (activeSpan) {
            activeSpan.setAttribute("chat.handoverPreparing", true);
          }

          const handoverResult = await handoverInput.waitWithIdleTimeout({
            idleTimeoutInSeconds: idleTimeoutInSeconds ?? payload.idleTimeoutInSeconds ?? 60,
            spanName: "waiting for handover signal",
          });

          if (!handoverResult.ok) {
            // Handler crashed before signaling — exit cleanly.
            return;
          }

          if (handoverResult.output.kind === "handover-skip") {
            // Sent only when the customer's handler aborts before
            // producing a finishReason. Normal pure-text and
            // tool-call finishes go through `kind: "handover"` with
            // `isFinal: true | false`. Exit without firing any turn
            // hooks.
            return;
          }

          // kind === "handover": stash the partial assistant message
          // so turn-0 setup can append it after loading user
          // messages. Two branches downstream, switched by `isFinal`:
          //   - `false`: customer's step 1 ended with `tool-calls`.
          //     The agent's `streamText` sees pending tool-calls (via
          //     the approval round in the partial) and executes them,
          //     then runs step 2's LLM call.
          //   - `true`: customer's step 1 ended pure-text. The agent
          //     runs the turn-loop hooks but SKIPS the `streamText`
          //     call entirely (the response is already complete).
          //     `onTurnComplete` fires with the partial as
          //     `responseMessage` so persistence works normally.
          locals.set(chatHandoverPartialKey, handoverResult.output.partialAssistantMessage);
          // Stash the customer-side step-1 messageId. Turn-0 setup
          // uses it to seed the synthesized partial UIMessage with the
          // SAME id, so the agent's post-handover chunks merge into
          // the same assistant message on the browser side.
          if (handoverResult.output.messageId) {
            locals.set(chatHandoverMessageIdKey, handoverResult.output.messageId);
          }
          locals.set(chatHandoverIsFinalKey, handoverResult.output.isFinal);

          // Synthesize a wire payload that the turn loop treats as a
          // normal first-turn message. The accumulator was already seeded
          // at boot from `payload.headStartMessages` (see B.3 head-start
          // bootstrap), so the rewritten `submit-message` carries no
          // delta — the loop runs streamText against the seeded state.
          currentWirePayload = {
            ...payload,
            trigger: "submit-message",
            message: undefined,
            headStartMessages: undefined,
          } as ChatTaskWirePayload<TUIMessage, inferSchemaIn<TClientDataSchema>>;
        }

        // Continuation-wait: a continuation run (post-`endRun`,
        // post-waitpoint-timeout, etc.) booted with no incoming message.
        // The server strips the Session's basePayload `message` /
        // `messages` / `trigger` on continuation so a stale one-shot boot
        // payload doesn't re-fire on every resume. Without a real first
        // message, we have nothing to process at turn 0 — wait silently
        // for the next session.in record before entering the turn loop.
        // Unlike preload, `onPreload` does NOT fire (the chat already
        // started); `onChatStart` will fire on the first turn with
        // `continuation: true, preloaded: false`.
        if (
          !preloaded &&
          payload.continuation === true &&
          !payload.message &&
          payload.trigger !== "handover-prepare" &&
          payload.trigger !== "close"
        ) {
          if (activeSpan) {
            activeSpan.setAttribute("chat.continuationWaiting", true);
          }

          const continuationClientData = (
            parseClientData ? await parseClientData(payload.metadata) : payload.metadata
          ) as inferSchemaOut<TClientDataSchema>;

          // Recovery-boot injection: if `onRecoveryBoot` (or its default
          // `inFlightUsers`) populated `bootInjectedQueue`, dispatch the
          // first synthesized payload as the very first turn instead of
          // waiting on the live session.in. Subsequent recovered turns
          // get drained by the end-of-turn picker below.
          if (bootInjectedQueue.length > 0) {
            currentWirePayload = dispatchBootInjected();
          } else {
            const effectiveIdleTimeout = idleTimeoutInSeconds ?? payload.idleTimeoutInSeconds;
            const effectiveTurnTimeout =
              (metadata.get(TURN_TIMEOUT_METADATA_KEY) as string | undefined) ?? turnTimeout;

            const continuationResult = await messagesInput.waitWithIdleTimeout({
              idleTimeoutInSeconds: effectiveIdleTimeout,
              timeout: effectiveTurnTimeout,
              spanName: "first message (continuation)",
              onSuspend: onChatSuspend
                ? async () => {
                    await tracer.startActiveSpan(
                      "onChatSuspend()",
                      async () => {
                        await onChatSuspend({
                          phase: "continuation",
                          ctx,
                          chatId: payload.chatId,
                          runId: ctx.run.id,
                          clientData: continuationClientData,
                        });
                      },
                      {
                        attributes: {
                          [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onComplete",
                          [SemanticInternalAttributes.COLLAPSED]: true,
                          "chat.id": payload.chatId,
                          "chat.suspend.phase": "continuation",
                        },
                      }
                    );
                  }
                : undefined,
              onResume: onChatResume
                ? async () => {
                    await tracer.startActiveSpan(
                      "onChatResume()",
                      async () => {
                        await onChatResume({
                          phase: "continuation",
                          ctx,
                          chatId: payload.chatId,
                          runId: ctx.run.id,
                          clientData: continuationClientData,
                        });
                      },
                      {
                        attributes: {
                          [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onStart",
                          [SemanticInternalAttributes.COLLAPSED]: true,
                          "chat.id": payload.chatId,
                          "chat.resume.phase": "continuation",
                        },
                      }
                    );
                  }
                : undefined,
            });

            if (!continuationResult.ok) {
              // Timed out waiting for the customer's next message — exit.
              return;
            }

            currentWirePayload = continuationResult.output as ChatTaskWirePayload<
              TUIMessage,
              inferSchemaIn<TClientDataSchema>
            >;

            if (currentWirePayload.trigger === "close") {
              return;
            }
          } // end else (no boot-injected first turn)
        }

        for (let turn = 0; turn < maxTurns; turn++) {
          armTurnStartMarker(currentWirePayload);
          let turnClientData: unknown = payload.metadata;
          // Declared here so the finally can detach it — a handler leaked past
          // its turn duplicates every mid-stream message into the shared buffer.
          let turnMsgSub: { off: () => void } | undefined;
          let stopTurnHandoverSignal: (() => void) | undefined;
          let turnControlSub: { off: () => void } | undefined;
          let capturedPartialResponse: TUIMessage | undefined;
          let responseCommitted = false;
          const turnBufferedChunks: UIMessageChunk[] = [];
          let channelConn: AnyChannelConnector | undefined;
          let channelWorkingReaction: string | undefined;
          let channelWireEvent: { event: unknown; deliveryId: string } | undefined;
          /** The connector's posting handle for this turn: from `bind(event)` on a channel turn, else the session binding. */
          let channelHandle: unknown;
          /** True when no channel delivery started this turn and egress goes through the session binding. */
          let boundTurn = false;
          let channelAckRef: string | undefined;
          let channelStreamEditor: ChannelStreamEditor | undefined;
          let droppedStaleInteraction = false;
          /** True when the connector mapped this delivery to an empty message: no turn runs. */
          let droppedEmptyMessage = false;
          let droppedUnknownConnector = false;
          /** True when this delivery was a stop the connector drops while idle: no turn runs. */
          let droppedIdleControl = false;
          /** This turn's native reply stream (`delivery: "stream"` with a `stream()` hook). */
          let channelReplyStream: ChannelReplyStream | undefined;
          /** True once this turn reported `working`, so its end reports the outcome. */
          let channelLifecycleStarted = false;
          /** When this turn started, to tell a stop meant for an earlier turn from one for this turn. */
          const channelTurnStartedAt = Date.now();
          /** True when this turn is a channel or bound turn that runs (not a dropped delivery). */
          let channelTurnRan = false;
          /** True when this turn resolves a pending tool call from a channel interaction callback. */
          let channelInteractionResolved = false;
          let channelFinalAnswerPosted = false;
          let channelFinalSendFailed = false;
          /** The stream-level error (an `error` chunk) this turn ended on, if any; posted to the channel in place of an empty reply. */
          let channelStreamErrorText: string | undefined;
          /** The original error behind that chunk, captured from `toUIMessageStream`'s `onError` when auto-piping. */
          let channelStreamError: unknown;
          /** The text this turn streamed, so the channel reply is this turn's answer and not the whole message. */
          let channelTurnText: string | undefined;
          try {
            // Extract turn-level context before entering the span. Slim
            // wire: at most one delta message per record. `headStartMessages`
            // is consumed at boot only (via `payload.headStartMessages`)
            // and intentionally discarded here.
            const clickedAction = channelClickAction(channels, currentWirePayload.channelEvent);
            let actionChannel: ChannelActionSource | undefined;
            if (clickedAction !== undefined) {
              const { channelEvent: clicked, ...withoutChannelEvent } = currentWirePayload;
              const click = clicked as { connectorId: string; event: unknown; deliveryId: string };
              actionChannel = {
                connectorId: click.connectorId,
                provider: channels?.find((c) => c.id === click.connectorId)?.source ?? "custom",
                event: click.event,
                deliveryId: click.deliveryId,
              };
              currentWirePayload = {
                ...withoutChannelEvent,
                trigger: "action",
                action: clickedAction,
                actionSource: "channel",
              } as typeof currentWirePayload;
            }
            const {
              metadata: wireMetadata,
              message: incomingMessage,
              headStartMessages: _hsm,
              channelEvent: wireChannelEvent,
              ...restWire
            } = currentWirePayload;
            void _hsm;
            channelWireEvent = wireChannelEvent;
            let effectiveIncomingMessage =
              incomingMessage === undefined
                ? undefined
                : (sanitizeClientMessage(incomingMessage) as typeof incomingMessage);
            const clientData = (
              parseClientData ? await parseClientData(wireMetadata) : wireMetadata
            ) as inferSchemaOut<TClientDataSchema>;
            turnClientData = clientData;
            turnIsActionTurn = false;
            currentTurnSource = wireChannelEvent
              ? "channel"
              : currentWirePayload.actionSource === "webhook"
                ? "webhook"
                : "client";
            currentTurnConnectorId = undefined;
            if (wireChannelEvent) {
              channelConn = channels?.find((c) => c.id === wireChannelEvent.connectorId);
              if (channelConn) {
                currentTurnConnectorId = channelConn.id;
                let idleControl: ChannelControl | null = null;
                if (channelConn.onControl) {
                  try {
                    idleControl = channelConn.onControl(wireChannelEvent.event);
                  } catch (controlError) {
                    logger.warn("chat.agent: channel onControl threw; treating as a message", {
                      error: controlError,
                    });
                  }
                }
                const stopForEndedTurn =
                  idleControl?.at !== undefined &&
                  lastChannelTurnEndedAt !== undefined &&
                  idleControl.at < lastChannelTurnEndedAt;
                droppedIdleControl =
                  idleControl?.kind === "stop" &&
                  (idleControl.whenIdle === "drop" || stopForEndedTurn);
                // Bind the session to this connector so a later turn that no channel delivery
                // started (an action turn, a browser message) can still answer into the thread.
                if (channelConn.bind && !droppedIdleControl) {
                  try {
                    const handle = channelConn.bind(wireChannelEvent.event);
                    if (handle !== null && handle !== undefined) {
                      const controls =
                        sessionChannelBinding?.connectorId === channelConn.id
                          ? sessionChannelBinding.controls
                          : undefined;
                      sessionChannelBinding = {
                        connectorId: channelConn.id,
                        handle,
                        boundAt: new Date().toISOString(),
                        deliveryId: wireChannelEvent.deliveryId,
                        ...(controls ? { controls } : {}),
                      };
                    }
                  } catch (bindError) {
                    logger.warn("chat.agent: channel bind() failed; session binding unchanged", {
                      error: bindError,
                    });
                  }
                }
                channelHandle =
                  sessionChannelBinding?.connectorId === channelConn.id
                    ? sessionChannelBinding.handle
                    : undefined;
                const rawInteraction = droppedIdleControl
                  ? null
                  : (channelConn.onInteraction?.(wireChannelEvent.event) ?? null);
                let interaction = rawInteraction
                  ? (resolveInteractionToolCallId(
                      rawInteraction,
                      accumulatedUIMessages as UIMessage[]
                    ) ?? null)
                  : null;
                const accumulatorHasInteractionToolCall =
                  interaction != null &&
                  accumulatedUIMessages.some((m) =>
                    ((m.parts ?? []) as { toolCallId?: unknown }[]).some(
                      (p) => p?.toolCallId === interaction!.toolCallId
                    )
                  );
                if (rawInteraction && loadContextHook && !accumulatorHasInteractionToolCall) {
                  try {
                    const hydratedForInteraction = (await loadContextHook({
                      chatId: currentWirePayload.chatId,
                      turn,
                      trigger: "submit-message",
                      incomingMessages: [],
                      previousMessages: [...accumulatedUIMessages],
                      clientData,
                      continuation,
                      previousRunId,
                    })) as TUIMessage[];
                    accumulatedUIMessages = hydratedForInteraction;
                    accumulatedMessages = await toModelMessages(hydratedForInteraction);
                    laneCompacted = false;
                    laneInjections = [];
                    locals.set(chatCurrentUIMessagesKey, accumulatedUIMessages);
                    if (!interaction) {
                      interaction =
                        resolveInteractionToolCallId(
                          rawInteraction,
                          accumulatedUIMessages as UIMessage[]
                        ) ?? null;
                    }
                  } catch (hydrateError) {
                    logger.warn(
                      "chat.agent: hydrateMessages for channel interaction resolution failed",
                      { error: hydrateError }
                    );
                  }
                }
                const resolutionMessage =
                  interaction && !channelStoppedToolCallIds.has(interaction.toolCallId)
                    ? buildInteractionResolutionMessage(
                        interaction,
                        accumulatedUIMessages as UIMessage[],
                        {
                          source: "channel",
                          connectorId: channelConn.id,
                          provider: channelConn.source,
                          deliveryId: wireChannelEvent.deliveryId,
                        }
                      )
                    : undefined;
                const channelInbound =
                  droppedIdleControl || resolutionMessage || rawInteraction
                    ? undefined
                    : channelConn.inbound(wireChannelEvent.event);
                if (droppedIdleControl) {
                  const staleStop =
                    idleControl?.at !== undefined &&
                    lastChannelTurnStartedAt !== undefined &&
                    idleControl.at < lastChannelTurnStartedAt;
                  if (!staleStop && loadContextHook && accumulatedUIMessages.length === 0) {
                    try {
                      const hydratedForStop = (await loadContextHook({
                        chatId: currentWirePayload.chatId,
                        turn,
                        trigger: "submit-message",
                        incomingMessages: [],
                        previousMessages: [],
                        clientData,
                        continuation,
                        previousRunId,
                      })) as TUIMessage[];
                      accumulatedUIMessages = hydratedForStop;
                      accumulatedMessages = await toModelMessages(hydratedForStop);
                      laneCompacted = false;
                      laneInjections = [];
                      locals.set(chatCurrentUIMessagesKey, accumulatedUIMessages);
                    } catch (hydrateError) {
                      logger.warn("chat.agent: hydrateMessages for a channel stop failed", {
                        error: hydrateError,
                      });
                    }
                  }
                  let lastAssistantIndex = -1;
                  for (let i = accumulatedUIMessages.length - 1; i >= 0; i--) {
                    if (accumulatedUIMessages[i]!.role === "assistant") {
                      lastAssistantIndex = i;
                      break;
                    }
                  }
                  const lastAssistant =
                    lastAssistantIndex === -1
                      ? undefined
                      : (accumulatedUIMessages[lastAssistantIndex] as UIMessage);
                  const stoppedCalls =
                    lastAssistant && !staleStop && idleControl?.whenIdle === "drop"
                      ? pendingToolCallsInMessage(lastAssistant)
                      : [];
                  if (lastAssistant && stoppedCalls.length > 0) {
                    const errorText = idleControl?.message || "stopped";
                    const stoppedMessage = stopPendingToolCalls(
                      lastAssistant,
                      new Set(stoppedCalls.map((call) => call.toolCallId)),
                      errorText
                    );
                    if (stoppedMessage) {
                      accumulatedUIMessages = accumulatedUIMessages.map((m, i) =>
                        i === lastAssistantIndex ? (stoppedMessage as TUIMessage) : m
                      );
                      const pausedRun = await toModelMessages([
                        stripProviderMetadata(lastAssistant) as TUIMessage,
                      ]);
                      if (pausedRun.length === 0) {
                        accumulatedMessages = [
                          ...accumulatedMessages,
                          ...(await toModelMessages([stoppedMessage as TUIMessage])),
                        ];
                      } else if (
                        !(await replaceModelRun(
                          accumulatedMessages,
                          lastAssistant,
                          stoppedMessage,
                          0,
                          pausedRun
                        ))
                      ) {
                        logger.warn(
                          "chat.agent: paused message not found at the model lane tail; reconverting the lane"
                        );
                        accumulatedMessages = await toModelMessages(
                          accumulatedUIMessages,
                          accumulatedUIMessages
                        );
                        laneCompacted = false;
                        laneInjections = [];
                      }
                      for (const call of stoppedCalls)
                        channelStoppedToolCallIds.add(call.toolCallId);
                      locals.set(chatCurrentUIMessagesKey, accumulatedUIMessages);
                    }
                    const refs =
                      sessionChannelBinding?.connectorId === channelConn.id
                        ? sessionChannelBinding.controls
                        : undefined;
                    const cancelled: ChannelCancelledToolCall[] = stoppedCalls.map((call) =>
                      refs?.[call.toolCallId] ? { ...call, ref: refs[call.toolCallId] } : call
                    );
                    for (const call of stoppedCalls) {
                      channelRenderedToolCallIds.delete(call.toolCallId);
                    }
                    if (refs && sessionChannelBinding) {
                      const remaining = Object.fromEntries(
                        Object.entries(refs).filter(
                          ([id]) => !stoppedCalls.some((call) => call.toolCallId === id)
                        )
                      );
                      const { controls: _controls, ...rest } = sessionChannelBinding;
                      void _controls;
                      sessionChannelBinding =
                        Object.keys(remaining).length > 0 ? { ...rest, controls: remaining } : rest;
                    }
                    await writeSnapshotOutsideTurn("channel-stop", { turn, clientData });
                    if (channelConn.cancelInteraction) {
                      try {
                        await channelConn.cancelInteraction(
                          cancelled,
                          channelTurnCtx(wireChannelEvent, channelHandle)
                        );
                      } catch (cancelError) {
                        logger.warn("chat.agent: channel cancelInteraction failed; continuing", {
                          error: cancelError,
                        });
                      }
                    }
                    await channelLifecycle.report(channelConn, "idle", {
                      ...channelTurnCtx(wireChannelEvent, channelHandle),
                      firstTurn: false,
                    });
                  }
                } else if (resolutionMessage) {
                  effectiveIncomingMessage = resolutionMessage as typeof incomingMessage;
                  channelInteractionResolved = true;
                  const resolvedCallId = interaction?.toolCallId;
                  const controlRefs = sessionChannelBinding?.controls;
                  if (resolvedCallId && controlRefs?.[resolvedCallId] && sessionChannelBinding) {
                    const { [resolvedCallId]: _resolved, ...remaining } = controlRefs;
                    void _resolved;
                    const { controls: _controls, ...rest } = sessionChannelBinding;
                    void _controls;
                    sessionChannelBinding =
                      Object.keys(remaining).length > 0 ? { ...rest, controls: remaining } : rest;
                  }
                  if (interaction && channelConn.finalizeInteraction) {
                    try {
                      await channelConn.finalizeInteraction(wireChannelEvent.event, interaction);
                    } catch (finalizeError) {
                      logger.warn("chat.agent: channel finalizeInteraction failed; continuing", {
                        error: finalizeError,
                      });
                    }
                  }
                } else if (rawInteraction) {
                  droppedStaleInteraction = true;
                  logger.debug(
                    "chat.agent: dropping stale channel interaction that matched no pending tool call",
                    {
                      deliveryId: wireChannelEvent.deliveryId,
                    }
                  );
                } else if (channelInbound === undefined || isEmptyChannelInbound(channelInbound)) {
                  droppedEmptyMessage = true;
                  logger.debug("chat.agent: dropping a channel delivery with an empty message", {
                    deliveryId: wireChannelEvent.deliveryId,
                  });
                } else {
                  // A session that starts on a conversation with history: let the connector supply
                  // it, so the agent answers with the context a reader of the thread has.
                  if (channelConn.seed && accumulatedUIMessages.length === 0) {
                    try {
                      const seeded = channelSeedMessages(
                        await channelConn.seed(wireChannelEvent.event, {
                          event: wireChannelEvent.event,
                          deliveryId: wireChannelEvent.deliveryId,
                        }),
                        {
                          source: "channel",
                          connectorId: channelConn.id,
                          provider: channelConn.source,
                          deliveryId: wireChannelEvent.deliveryId,
                        }
                      ) as TUIMessage[];
                      if (seeded.length > 0) {
                        accumulatedUIMessages = seeded;
                        accumulatedMessages = await toModelMessages(seeded);
                        locals.set(chatCurrentUIMessagesKey, accumulatedUIMessages);
                      }
                    } catch (seedError) {
                      logger.warn("chat.agent: channel seed() failed; starting the session empty", {
                        error: seedError,
                      });
                    }
                  }
                  effectiveIncomingMessage = channelUserMessage(
                    channelInbound,
                    currentWirePayload.messageId ?? wireChannelEvent.deliveryId,
                    {
                      source: "channel",
                      connectorId: channelConn.id,
                      provider: channelConn.source,
                      deliveryId: wireChannelEvent.deliveryId,
                      ...(wireChannelEvent.externalDeliveryId
                        ? { externalDeliveryId: wireChannelEvent.externalDeliveryId }
                        : {}),
                    }
                  ) as typeof incomingMessage;
                  if (channelConn.send && channelConn.ack) {
                    const recoveryPending = locals.get(chatChannelRecoveryPendingKey);
                    const recovered = recoveryPending?.value === true;
                    if (recovered) recoveryPending!.value = false;
                    const ackMessage = channelConn.ack(wireChannelEvent.event, { recovered });
                    if (ackMessage) {
                      try {
                        const ackResult = await channelConn.send(ackMessage, {
                          event: wireChannelEvent.event,
                          handle: channelHandle,
                          deliveryId: wireChannelEvent.deliveryId,
                          mode: channelConn.delivery,
                          final: false,
                          bound: false,
                        });
                        channelAckRef = ackResult?.ref;
                      } catch (ackError) {
                        logger.warn("chat.agent: channel ack post failed; continuing", {
                          error: ackError,
                        });
                      }
                    }
                  }
                  try {
                    channelWorkingReaction = await resolveReactionChoice(
                      channelConn.reactions?.working,
                      wireChannelEvent.event
                    );
                    if (channelWorkingReaction) {
                      await applyChannelReaction(channelConn, wireChannelEvent, {
                        name: channelWorkingReaction,
                      });
                    }
                  } catch (reactionError) {
                    logger.warn("chat.agent: channel working reaction failed", {
                      error: reactionError,
                    });
                  }
                }
              } else {
                droppedUnknownConnector = true;
                logger.warn(
                  "chat.agent: no channel connector matches this delivery; skipping turn",
                  {
                    connectorId: wireChannelEvent.connectorId,
                    deliveryId: wireChannelEvent.deliveryId,
                  }
                );
              }
            }
            if (
              !wireChannelEvent &&
              sessionChannelBinding &&
              currentWirePayload.trigger !== "close" &&
              currentWirePayload.trigger !== "preload"
            ) {
              // No channel delivery started this turn, but the session is bound to a channel: answer
              // into it. Reactions need the triggering message, so a bound turn adds none; its reply,
              // any error and any approval controls go to the bound thread.
              const bound = channels?.find((c) => c.id === sessionChannelBinding!.connectorId);
              if (bound?.send) {
                channelConn = bound;
                channelHandle = sessionChannelBinding.handle;
                boundTurn = true;
                currentTurnConnectorId = bound.id;
              }
            }
            const incomingMessages: TUIMessage[] = effectiveIncomingMessage
              ? [effectiveIncomingMessage as TUIMessage]
              : [];
            // Cleaning happens once here so `extractLastUserMessageText` and
            // every downstream consumer see the same message shape — and
            // `cleanupAbortedParts` no longer has to be re-applied below.
            const cleanedIncomingMessages: TUIMessage[] =
              incomingMessages.map(cleanIncomingMessage);
            const lastUserMessage = extractLastUserMessageText(cleanedIncomingMessages);

            channelTurnRan =
              !!channelConn &&
              !!(wireChannelEvent || boundTurn) &&
              currentWirePayload.trigger !== "action" &&
              !droppedIdleControl &&
              !droppedStaleInteraction &&
              !droppedEmptyMessage;
            const startChannelLifecycle = async () => {
              lastChannelTurnStartedAt = channelTurnStartedAt;
              if (!channelConn?.lifecycle) return;
              channelLifecycleStarted = true;
              if (sessionChannelBinding?.connectorId === channelConn.id) {
                sessionChannelBinding = { ...sessionChannelBinding, working: true };
              }
              await channelLifecycle.report(channelConn, "working", {
                ...channelTurnCtx(wireChannelEvent, channelHandle),
                firstTurn: accumulatedUIMessages.every(
                  (m) => (m.metadata as ChannelMessageMetadata | undefined)?.seeded === true
                ),
                ...(lastUserMessage ? { prompt: lastUserMessage } : {}),
              });
            };
            if (channelTurnRan) await startChannelLifecycle();

            // Actions are not turns. They use a different span name
            // and don't carry a turn.number. Branched on at `isAction`.
            const isAction = currentWirePayload.trigger === "action";
            const spanName = isAction ? "chat action" : `chat turn ${turn + 1}`;

            const continuesHandedOverTurn =
              resumedHandoverPayload !== undefined && currentWirePayload === resumedHandoverPayload;
            const turnAttributes: Attributes = {
              ...(isAction ? {} : { "turn.number": turn + 1 }),
              ...(continuesHandedOverTurn && replayedHandover
                ? {
                    "chat.handover.fromStep": replayedHandover.steps + 1,
                    ...(currentWirePayload.previousRunId
                      ? { "chat.handover.fromRun": currentWirePayload.previousRunId }
                      : {}),
                  }
                : {}),
              "gen_ai.conversation.id": currentWirePayload.chatId,
              "gen_ai.operation.name": "chat",
              "chat.trigger": currentWirePayload.trigger,
              [SemanticInternalAttributes.STYLE_ICON]: isAction
                ? "tabler-bolt"
                : "tabler-message-chatbot",
              [SemanticInternalAttributes.ENTITY_TYPE]: isAction ? "chat-action" : "chat-turn",
            };

            if (lastUserMessage && recordUserMessage) {
              turnAttributes["chat.user_message"] = lastUserMessage;

              // Show a truncated preview of the user message as an accessory
              const preview =
                lastUserMessage.length > 80
                  ? lastUserMessage.slice(0, 80) + "..."
                  : lastUserMessage;
              Object.assign(
                turnAttributes,
                accessoryAttributes({
                  items: [{ text: preview, variant: "normal" }],
                  style: "codepath",
                })
              );
            }

            if (wireMetadata !== undefined && recordClientData) {
              turnAttributes["chat.client_data"] =
                typeof wireMetadata === "string" ? wireMetadata : JSON.stringify(wireMetadata);
            }

            const turnResult = await tracer.startActiveSpan(
              spanName,
              async (turnSpan) => {
                // (errors are caught by the outer try/catch which writes an error chunk)
                locals.set(chatPipeCountKey, 0);
                locals.set(chatDeferKey, new Set());
                locals.set(chatOutGateKey, createChatOutGate());
                locals.set(chatCompactionStateKey, undefined);
                locals.set(chatSteeringQueueKey, []);
                await locals.get(chatManagedResponseKey)?.close();
                locals.set(chatManagedResponseKey, undefined);
                locals.set(chatManagedResponseActiveKey, true);
                // NOTE: chatBackgroundQueueKey is NOT reset here — messages injected
                // by deferred work from the previous turn's onTurnComplete need to
                // survive into the next turn. The queue is drained before run().
                locals.set(chatInjectedMessageIdsKey, new Set());

                // Store chat context for auto-detection by task-tool subtasks (ai.toolExecute / legacy ai.tool)
                locals.set(chatTurnContextKey, {
                  chatId: currentWirePayload.chatId,
                  turn,
                  continuation,
                  clientData,
                  recordUserMessage,
                });

                // Resolve the per-turn `tools` set now that turn context
                // (incl. parsed clientData) exists, so every toModelMessages
                // call this turn can re-apply tool `toModelOutput`.
                await resolveTurnTools();

                // The channel surface for this turn, handed to run() and reachable from a tool's
                // execute through chat.surface(), so a connector can ship tools the model drives.
                const channelSurface = buildChannelRunSurface(
                  channelConn,
                  wireChannelEvent,
                  channelHandle
                );
                locals.set(chatChannelSurfaceKey, channelSurface);

                // Per-turn stop controller (reset each turn)
                const stopController = new AbortController();
                currentStopController = stopController;
                locals.set(chatStopControllerKey, stopController);

                // Three signals for the user's run function
                const stopSignal = stopController.signal;
                const cancelSignal = runSignal;
                const combinedSignal = AbortSignal.any([runSignal, stopController.signal]);

                // Mid-turn handover, both sides. `resumingHandover`: this turn continues a
                // reply the previous run handed over. `turnHandover`: this run may be asked
                // to hand its own turn over once the managed pipe arms it.
                const resumingHandover =
                  resumedHandoverPayload !== undefined &&
                  currentWirePayload === resumedHandoverPayload;
                if (resumingHandover) {
                  resumedHandoverStopSub?.off();
                  resumedHandoverStopSub = undefined;
                  if (resumedHandoverStopped) stopController.abort("stopped");
                }
                // With `versionSkew: "follow-mid-turn"` the run listens for the environment's
                // skew protection threshold signal while the turn runs. Listening delivers the
                // latest one first, so a turn that starts after a set hands over at its first
                // step boundary too. The run decides from its own version and task: nothing is
                // looked up per run.
                const listening = listenForTurnHandover(versionSkew);
                const turnHandover = listening.turnHandover;
                if (resumingHandover) turnHandover.stepOffset = replayedHandover?.steps;
                stopTurnHandoverSignal = listening.stop;
                let armedHandover: ArmedTurnHandover | undefined;

                const pmConfig = locals.get(chatPendingMessagesKey);
                // Messages sent while the turn was handed over were recovered as later turns.
                // On one run they would have reached `pendingMessages` at this step boundary,
                // so offer them here; one that is injected doesn't also run as a turn.
                if (resumingHandover && pmConfig) {
                  const queue = locals.get(chatSteeringQueueKey) ?? [];
                  for (const queued of [...bootInjectedQueue]) {
                    const message = queued.message as TUIMessage | undefined;
                    const seqNum = recoveredSeqByPayload.get(queued);
                    if (!message || message.role !== "user" || seqNum === undefined) continue;
                    try {
                      queue.push({
                        uiMessage: message,
                        modelMessages: await toModelMessages([message]),
                        claim: () => {
                          const at = bootInjectedQueue.indexOf(queued);
                          if (at === -1) return false;
                          bootInjectedQueue.splice(at, 1);
                          chatInputRouter().settleRecovered(seqNum);
                          return true;
                        },
                        release: () => {
                          if (bootInjectedQueue.includes(queued)) return;
                          bootInjectedQueue.unshift(queued);
                          chatInputRouter().markRecovered([seqNum]);
                        },
                      });
                    } catch {
                      /* conversion failed: it runs as its own turn */
                    }
                  }
                  locals.set(chatSteeringQueueKey, queue);
                }
                /**
                 * Only attached when there is a steering config to feed. Without
                 * one a mid-turn message is left queued on the router, which is
                 * what holds the resume floor behind it: a record handed to a
                 * handler counts as terminally decided, so buffering one here
                 * published a cursor past a message held only in memory and a
                 * crash before the next turn lost it.
                 */
                const msgSub = pmConfig
                  ? chatInputRouter().observe(CHAT_ROUTE_MESSAGES, async (record) => {
                      const msg = (record.data as Extract<ChatInputChunk, { kind: "message" }>)
                        .payload;
                      const wireChannel = (msg as { channelEvent?: SteerableChannelEvent })
                        .channelEvent;
                      const steeredChannel =
                        wireChannel != null
                          ? channelSteeringMessage(
                              channels,
                              wireChannel,
                              (msg as { messageId?: string }).messageId
                            )
                          : undefined;
                      if (wireChannel != null && !steeredChannel) return;
                      // Slim wire: at most one delta message per record. The
                      // pendingMessages handler reads `msg.message` directly
                      // instead of slicing an array — a wire record arrives
                      // with the new user message in `.message`, or no message
                      // at all (regenerate / preload / close / handover-prepare).
                      const lastUIMessage = (steeredChannel?.message ?? msg.message) as
                        | TUIMessage
                        | undefined;
                      if (lastUIMessage && lastUIMessage.role === "user") {
                        if (pmConfig.onReceived) {
                          try {
                            await pmConfig.onReceived({
                              message: lastUIMessage as TUIMessage,
                              chatId: currentWirePayload.chatId,
                              turn,
                              clientData: chatEventContext().clientData,
                            });
                          } catch {
                            /* non-fatal */
                          }
                        }

                        try {
                          const queue = locals.get(chatSteeringQueueKey) ?? [];
                          // Deduplicate by message ID — guards against double-sends
                          if (
                            lastUIMessage.id &&
                            queue.some((e) => e.uiMessage.id === lastUIMessage.id)
                          ) {
                            return;
                          }
                          const converted = await toModelMessages([lastUIMessage]);
                          const modelMsgs =
                            steeredChannel && channelDownloader
                              ? await resolveChannelFiles(converted, channelDownloader)
                              : converted;
                          queue.push({
                            uiMessage: lastUIMessage as UIMessage,
                            modelMessages: modelMsgs,
                            seqNum: record.seqNum,
                          });
                          locals.set(chatSteeringQueueKey, queue);
                        } catch {
                          /* conversion failed — skip steering queue */
                        }
                      }
                    })
                  : undefined;
                turnMsgSub = msgSub;

                /**
                 * Channel deliveries while this turn runs. A delivery the connector maps to `stop`
                 * aborts this turn through the same controller the stop input uses, and is taken
                 * off the route so it does not also run as a turn. Any other message is
                 * acknowledged through the connector's `received` as soon as it arrives, and left
                 * queued for steering or the next turn.
                 */
                const controlSub = channels?.some((c) => c.onControl || c.received)
                  ? chatInputRouter().observe(CHAT_ROUTE_MESSAGES, (record) => {
                      const msg = (record.data as Extract<ChatInputChunk, { kind: "message" }>)
                        .payload as { channelEvent?: SteerableChannelEvent };
                      const ce = msg.channelEvent;
                      if (!ce) return;
                      const conn = channels?.find((c) => c.id === ce.connectorId);
                      if (!conn) return;
                      let control: ChannelControl | null = null;
                      try {
                        control = conn.onControl?.(ce.event) ?? null;
                      } catch (controlError) {
                        logger.warn("chat.agent: channel onControl threw; treating as a message", {
                          error: controlError,
                        });
                      }
                      if (!control) {
                        acknowledgeChannelMessage(
                          conn,
                          ce,
                          sessionChannelBinding?.connectorId === conn.id
                            ? sessionChannelBinding.handle
                            : undefined
                        );
                        return;
                      }
                      if (control.kind !== "stop") return;
                      const earlierTurnStop =
                        control.at !== undefined && control.at < channelTurnStartedAt;
                      if (!earlierTurnStop && !stopController.signal.aborted) {
                        stopController.abort(
                          new DOMException(control.message || "stopped", "AbortError")
                        );
                      }
                      // Observers are offered a record before it is queued, so the take has to
                      // wait a tick or it finds nothing and the stop runs again as a turn.
                      void Promise.resolve().then(() => {
                        chatInputRouter().take(CHAT_ROUTE_MESSAGES, record.seqNum);
                      });
                    })
                  : undefined;
                turnControlSub = controlSub;

                // Track new messages for this turn (user input + assistant response).
                const turnNewModelMessages: ModelMessage[] = [];
                const turnNewUIMessages: TUIMessage[] = [];
                locals.set(chatTurnNewUIMessagesKey, turnNewUIMessages);
                // A head-start handover deliberately resumes from an assistant
                // message it spliced in, so it isn't a no-op turn.
                let splicedHandoverPartial = false;
                // The partial this turn spliced as it came, for a bound `streamText` that holds the
                // turn after the splice already left it to run.
                let splicedHandoverPartialAsHandedOver: ModelMessage[] | undefined;
                locals.set(chatHandoverPendingPartialKey, undefined);
                locals.set(chatHandoverRanStepKey, undefined);

                // ── Action handling ──────────────────────────────────────
                // Actions arrive on the same input stream but with
                // trigger === "action". They are NOT turns — only
                // `hydrateMessages` and `onAction` fire. No turn lifecycle
                // hooks (`onTurnStart` / `prepareMessages` /
                // `onBeforeTurnComplete` / `onTurnComplete`) and no
                // `run()` invocation. To produce a model response from
                // an action, return a `StreamTextResult` (auto-piped),
                // string, or UIMessage from `onAction`. Turn counter
                // does not advance.
                let actionResult: unknown = undefined;
                /** Set when `onAction` returned `chat.turn()`: the turn block below runs. */
                let actionTurn = false;
                /**
                 * Whether this action changed the conversation, by rolling history
                 * back or by streaming a response. Drives the single snapshot write
                 * at the end — an action never reaches the turn-complete path that
                 * normally does it.
                 */
                let actionChangedHistory = false;
                if (isAction) {
                  // Parse and validate the action payload
                  const isWebhookAction = currentWirePayload.actionSource === "webhook";
                  const parsedAction =
                    parseAction && !isWebhookAction
                      ? await parseAction(currentWirePayload.action)
                      : currentWirePayload.action;

                  // Hydrate messages from backend if configured
                  if (loadContextHook) {
                    const hydrated = await tracer.startActiveSpan(
                      "hydrateMessages()",
                      async () => {
                        return loadContextHook({
                          chatId: currentWirePayload.chatId,
                          turn,
                          trigger: "action",
                          incomingMessages: [] as TUIMessage[],
                          previousMessages: [...accumulatedUIMessages],
                          clientData,
                          continuation,
                          previousRunId,
                        });
                      },
                      {
                        attributes: {
                          [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onStart",
                          [SemanticInternalAttributes.COLLAPSED]: true,
                          "chat.id": currentWirePayload.chatId,
                          "chat.trigger": "action",
                        },
                      }
                    );
                    accumulatedUIMessages = [...hydrated] as TUIMessage[];
                    accumulatedMessages = await toModelMessages(hydrated);
                    laneCompacted = false;
                    laneInjections = [];
                    locals.set(chatCurrentUIMessagesKey, accumulatedUIMessages);
                  }

                  // Fire onAction — handler may mutate state via
                  // `chat.history.*` and / or return a model response.
                  if (onAction) {
                    actionResult = await tracer.startActiveSpan(
                      "onAction()",
                      async () => {
                        return await onAction({
                          action: parsedAction as any,
                          chatId: currentWirePayload.chatId,
                          turn,
                          clientData,
                          uiMessages: accumulatedUIMessages,
                          messages: accumulatedMessages,
                          ...(actionChannel ? { channel: actionChannel } : {}),
                        });
                      },
                      {
                        attributes: {
                          [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onStart",
                          [SemanticInternalAttributes.COLLAPSED]: true,
                          "chat.id": currentWirePayload.chatId,
                          "chat.action":
                            typeof parsedAction === "object" && parsedAction !== null
                              ? JSON.stringify(parsedAction)
                              : String(parsedAction),
                        },
                      }
                    );

                    // Apply chat.history mutations from onAction
                    const actionOverride = locals.get(chatOverrideMessagesKey);
                    if (actionOverride) {
                      locals.set(chatOverrideMessagesKey, undefined);
                      accumulatedUIMessages = [...actionOverride] as TUIMessage[];
                      accumulatedMessages = await toModelMessages(actionOverride, actionOverride);
                      laneCompacted = false;
                      laneInjections = [];
                      locals.set(chatCurrentUIMessagesKey, accumulatedUIMessages);

                      actionChangedHistory = true;
                    }
                  } else {
                    warnMissingOnActionOnce();
                  }
                }

                // ── Message handling (non-action turns) ───────────────────
                //
                // Slim wire: at most one delta message arrives per record.
                // The accumulator was already seeded at boot from a durable
                // snapshot + `session.out` replay (or `hydrateMessages`,
                // which also fires per-turn below). Per-turn handling is
                // therefore a delta merge, not a full-history reset.
                if (
                  currentWirePayload.trigger !== "action" &&
                  !droppedStaleInteraction &&
                  !droppedEmptyMessage &&
                  !droppedUnknownConnector &&
                  !droppedIdleControl
                ) {
                  let cleanedUIMessages: TUIMessage[] = cleanedIncomingMessages;

                  // Turn-0 head-start with hydrateMessages: the boot seeding from
                  // `payload.headStartMessages` is non-hydrate-only, so ship the
                  // route handler's first-turn history to the hydrate hook as
                  // incoming messages instead (gated on the pending handover).
                  if (
                    turn === 0 &&
                    loadContextHook &&
                    cleanedUIMessages.length === 0 &&
                    (locals.get(chatHandoverPartialKey)?.length ?? 0) > 0 &&
                    Array.isArray(payload.headStartMessages) &&
                    payload.headStartMessages.length > 0
                  ) {
                    cleanedUIMessages = payload.headStartMessages as TUIMessage[];
                  }

                  if (!loadContextHook) {
                    cleanedUIMessages = resolveIncomingAgainstHistory(
                      cleanedUIMessages,
                      accumulatedUIMessages
                    );
                  }

                  // Validate/transform UIMessages before conversion — catches malformed
                  // messages from storage or untrusted input before they reach the model.
                  // Slim wire: triggers like `regenerate-message` carry no incoming
                  // message; nothing to validate, so skip the hook to avoid feeding
                  // `[]` to validators (AI SDK's `validateUIMessages` rejects empty).
                  if (onValidateMessages && cleanedUIMessages.length > 0) {
                    cleanedUIMessages = (await tracer.startActiveSpan(
                      "onValidateMessages()",
                      async () => {
                        return onValidateMessages({
                          messages: cleanedUIMessages as TUIMessage[],
                          chatId: currentWirePayload.chatId,
                          turn,
                          clientData: chatEventContext().clientData,
                          trigger: currentWirePayload.trigger as ValidateMessagesEvent["trigger"],
                        });
                      },
                      {
                        attributes: {
                          [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onStart",
                          [SemanticInternalAttributes.COLLAPSED]: true,
                          "chat.id": currentWirePayload.chatId,
                          "chat.turn": turn + 1,
                          "chat.messages.count": cleanedUIMessages.length,
                        },
                      }
                    )) as TUIMessage[];
                  }

                  if (loadContextHook) {
                    // Snapshot the ids the accumulator knew BEFORE this
                    // turn ran — used below to decide whether an
                    // incoming wire message is genuinely new or just a
                    // state advance on an existing entry. We can't use
                    // the post-`hydrateMessages` array for this because
                    // the canonical hook pattern pushes the incoming
                    // user message into the persisted chain and
                    // returns it.
                    const previouslyKnownMessageIds = new Set(
                      accumulatedUIMessages
                        .map((m) => m.id)
                        .filter((id): id is string => typeof id === "string")
                    );

                    // Backend hydration: load the full message history from the user's
                    // backend, replacing the built-in accumulator entirely. With slim
                    // wire, `incomingMessages` is consistently 0-or-1-length — what
                    // was always true for `submit-message` is now true for every
                    // trigger.
                    const hydrated = await tracer.startActiveSpan(
                      "hydrateMessages()",
                      async () => {
                        return loadContextHook({
                          chatId: currentWirePayload.chatId,
                          turn,
                          trigger: currentWirePayload.trigger as
                            | "submit-message"
                            | "regenerate-message",
                          incomingMessages: cleanedUIMessages as TUIMessage[],
                          previousMessages: [...accumulatedUIMessages],
                          clientData,
                          continuation,
                          previousRunId,
                        });
                      },
                      {
                        attributes: {
                          [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onStart",
                          [SemanticInternalAttributes.COLLAPSED]: true,
                          "chat.id": currentWirePayload.chatId,
                          "chat.turn": turn + 1,
                          "chat.trigger": currentWirePayload.trigger,
                          "chat.incoming_messages.count": cleanedUIMessages.length,
                        },
                      }
                    );

                    // Per-turn merge of incoming wire messages onto the hydrated
                    // chain. Hydrated stays authoritative for text, reasoning
                    // blobs, provider metadata, and tool `input`; we only
                    // overlay tool-part state/output/errorText for tool calls
                    // the wire copy has just resolved. Apps that slim the wire
                    // copy to fit the .in/append cap (or drop fields they
                    // re-source from their own DB) get the hydrated copy
                    // through unchanged.
                    const hydratedChain = dropUnbackedToolResolutions(hydrated as TUIMessage[]);
                    const resolvedIncoming = resolveIncomingAgainstHistory(
                      cleanedUIMessages,
                      hydratedChain
                    );
                    const merged = [...hydratedChain];
                    for (const incoming of resolvedIncoming) {
                      if (!incoming.id) continue;
                      const idx = merged.findIndex((m) => m.id === incoming.id);
                      if (idx !== -1) {
                        merged[idx] = mergeIncomingIntoHydrated(
                          merged[idx]!,
                          incoming
                        ) as TUIMessage;
                      }
                    }

                    // The handed-over reply's steps are only in the seeded chain (the previous run
                    // never reached onTurnComplete), so the hook's history can't hold them: keep the
                    // partial, after the message it answers.
                    const handedOverPartial = resumingHandover
                      ? accumulatedUIMessages.at(-1)
                      : undefined;
                    if (handedOverPartial?.role === "assistant") {
                      const withoutPartial = merged.filter((m) => m.id !== handedOverPartial.id);
                      merged.length = 0;
                      merged.push(...withoutPartial);
                      for (const received of usersBeforeHandedOverPartial(accumulatedUIMessages)) {
                        if (!merged.some((m) => m.id === received.id)) merged.push(received);
                      }
                      merged.push(handedOverPartial);
                    }

                    accumulatedUIMessages = merged;
                    accumulatedMessages = await toModelMessages(merged);
                    laneCompacted = false;
                    laneInjections = [];
                    locals.set(chatCurrentUIMessagesKey, accumulatedUIMessages);

                    // Track new messages for onTurnComplete.newUIMessages.
                    // Only push for genuinely new ids — HITL continuations
                    // whose incoming wire id matches an existing entry are
                    // state advances on an old message, not new messages.
                    // We compare against `previouslyKnownMessageIds`
                    // captured BEFORE hydration, not against `hydrated`:
                    // the canonical hydrate pattern pushes the incoming
                    // user message into the persisted chain and returns
                    // it, so the new id IS in `hydrated`, which would
                    // wrongly drop every fresh user turn from
                    // `newUIMessages`. The non-hydrate branch below has
                    // the same "push only on append" semantic via its
                    // own append-vs-replace path.
                    if (
                      currentWirePayload.trigger === "submit-message" &&
                      resolvedIncoming.length > 0
                    ) {
                      const lastUI = resolvedIncoming[resolvedIncoming.length - 1]!;
                      const matchedExisting =
                        lastUI.id !== undefined && previouslyKnownMessageIds.has(lastUI.id);
                      if (!matchedExisting) {
                        turnNewUIMessages.push(lastUI);
                        const lastModel = (await toModelMessages([lastUI]))[0];
                        if (lastModel) turnNewModelMessages.push(lastModel);
                      }
                    }
                  } else {
                    // Default delta-merge accumulation.
                    //
                    // The accumulator was seeded at boot from snapshot+replay,
                    // so it already reflects prior history. Per-turn handling
                    // appends/replaces the single incoming delta message and
                    // (for regenerate) trims the tail.
                    if (currentWirePayload.trigger === "regenerate-message") {
                      // Regenerate: trim trailing assistant messages from the
                      // accumulator until the tail is a user message. AI SDK's
                      // frontend `regenerate()` already removed the trailing
                      // assistant from its local store; the wire signals "do
                      // the same here", and the agent re-runs from the new
                      // tail. No incoming message accompanies this trigger.
                      while (
                        accumulatedUIMessages.length > 0 &&
                        accumulatedUIMessages[accumulatedUIMessages.length - 1]!.role !== "user"
                      ) {
                        accumulatedUIMessages.pop();
                      }
                      accumulatedMessages = await toModelMessages(
                        accumulatedUIMessages,
                        accumulatedUIMessages
                      );
                      laneCompacted = false;
                      laneInjections = [];
                    } else if (cleanedUIMessages.length > 0) {
                      // Submit-message (and the special-cased
                      // handover-prepare → submit-message rewrite earlier in
                      // this scope): merge-or-append for the single delta
                      // message.
                      //
                      // Tool approval responses arrive as a single assistant
                      // message whose id collides with the existing assistant
                      // in the accumulator — we merge the resolved tool-part
                      // resolutions onto the existing entry, keeping text,
                      // reasoning, and tool `input` from the prior snapshot.
                      let replaced = false;
                      const replacedPairs: {
                        previous: TUIMessage;
                        merged: TUIMessage;
                        isLast: boolean;
                      }[] = [];
                      for (const incoming of cleanedUIMessages) {
                        const idx = accumulatedUIMessages.findIndex((m) => m.id === incoming.id);
                        if (idx !== -1) {
                          const previous = accumulatedUIMessages[idx]!;
                          accumulatedUIMessages[idx] = mergeIncomingIntoHydrated(
                            previous,
                            incoming
                          ) as TUIMessage;
                          replacedPairs.push({
                            previous,
                            merged: accumulatedUIMessages[idx]!,
                            isLast: idx === accumulatedUIMessages.length - 1,
                          });
                          replaced = true;
                        } else {
                          accumulatedUIMessages.push(incoming as TUIMessage);
                          turnNewUIMessages.push(incoming as TUIMessage);
                        }
                      }
                      if (replaced) {
                        let inPlace = true;
                        for (const { previous, merged, isLast } of replacedPairs) {
                          if (
                            !(await replaceModelRun(
                              accumulatedMessages,
                              previous,
                              merged,
                              0,
                              undefined,
                              isLast
                            ))
                          ) {
                            inPlace = false;
                            break;
                          }
                        }
                        if (!inPlace) {
                          logger.warn(
                            "chat.agent: replaced message not found at the model lane tail; reconverting the lane"
                          );
                          accumulatedMessages = await toModelMessages(
                            accumulatedUIMessages,
                            accumulatedUIMessages
                          );
                          laneCompacted = false;
                          laneInjections = [];
                        }
                      } else {
                        const incomingModelMessages = await toModelMessages(cleanedUIMessages);
                        accumulatedMessages.push(...incomingModelMessages);
                      }
                      if (turnNewUIMessages.length > 0) {
                        turnNewModelMessages.push(...(await toModelMessages(turnNewUIMessages)));
                      }
                    }
                    // `preload` / `close` / `handover-prepare` and submits
                    // with no incoming message fall through with the boot-
                    // seeded accumulator unchanged.
                  }

                  if (turn === 0) {
                    // Head-start handover splice (turn 0 only, BOTH
                    // accumulation branches — hydrate and default): the
                    // `chat.handover` route handler signalled a mid-turn
                    // handover, so splice its partial assistant response
                    // (text + pending tool-calls + the synthesized
                    // tool-approval round) onto the accumulator.
                    // `streamText` then hits AI SDK's initial-tool-
                    // execution branch, runs the agent-side tool executes,
                    // and resumes from step 2 — skipping the first model
                    // call (already done by the handler).
                    //
                    // We also synthesize a UIMessage form of the partial
                    // assistant and push it to `accumulatedUIMessages` so
                    // AI SDK's `processUIMessageStream` (invoked when the
                    // run loop calls `runResult.toUIMessageStream({
                    // onFinish })`) can initialize `state.message` from
                    // the trailing assistant in `originalMessages`. Without
                    // that, the `tool-output-available` chunks emitted by
                    // the initial-tool-execution branch can't find their
                    // matching tool-call in state and AI SDK throws
                    // `UIMessageStreamError: No tool invocation found`.
                    const pendingHandoverPartial = locals.get(chatHandoverPartialKey);
                    if (pendingHandoverPartial && pendingHandoverPartial.length > 0) {
                      // Before any tool runs: a step the user has to answer for stays with them.
                      // The route's own request for a call, or a tool on `chat.agent({ tools })`
                      // whose `needsApproval` is `true` or any function, holds the whole step
                      // before `run`: the agent drops the approvals the route synthesized, asks
                      // about every call, and ends the turn awaiting the answers, like a final
                      // reply. A function is not evaluated: what `run` will pass it is unknown, and
                      // a `run` that calls `ai`'s own `streamText`, `generateText` or
                      // `ToolLoopAgent` has no hook, so the AI SDK would run the approved call
                      // unasked. That fails closed, and can over-ask.
                      //
                      // A `false` or absent `needsApproval` is not held here. What only the bound
                      // `streamText` gates (its tools, `toolApproval`, context) is decided there.
                      //
                      // When `run` never calls the bound `streamText`, nothing runs the approved
                      // calls either: only an AI SDK call that receives these messages executes
                      // approved calls from history.
                      const step = holdHandoverPartial(pendingHandoverPartial, {
                        tools: locals.get(chatResolvedToolsKey),
                      });
                      const spliced = spliceHandoverPartial(
                        accumulatedMessages,
                        accumulatedUIMessages,
                        {
                          partialAssistantMessage: step.partial,
                          messageId: locals.get(chatHandoverMessageIdKey),
                        }
                      );
                      if (spliced) locals.set(chatHandoverSplicedRunKey, spliced);
                      // Judged after the splice: a hydrated chain's copy of the message may already
                      // have finished or answered some of the calls. While a call still awaits the
                      // user the step is held, and a stored decision with no result is asked again.
                      // With none awaiting, the step is not held and `run` goes on from the history,
                      // where the AI SDK runs an approved call that has no result.
                      const status = step.holds
                        ? heldReplyStatus(
                            accumulatedUIMessages,
                            spliced?.id ?? locals.get(chatHandoverMessageIdKey),
                            step.partial,
                            step.asked
                          )
                        : undefined;
                      if (status?.waiting) {
                        locals.set(chatHandoverIsFinalKey, true);
                        locals.set(chatHandoverHeldKey, {
                          asked: status.asked,
                          settled: status.settled,
                        });
                      } else {
                        splicedHandoverPartialAsHandedOver = pendingHandoverPartial;
                      }
                      locals.set(chatHandoverPartialKey, []); // consume once
                      splicedHandoverPartial = true;
                    }
                  }

                  if (resumingHandover) {
                    // The message this reply answers (and any steer the previous run injected
                    // into it) was received by the previous run. It is still this turn's, so
                    // `onTurnComplete` gets it with the reply.
                    const received = usersBeforeHandedOverPartial(accumulatedUIMessages);
                    turnNewUIMessages.push(...received);
                    if (received.length > 0) {
                      turnNewModelMessages.push(...(await toModelMessages(received)));
                    }
                  }

                  locals.set(chatCurrentUIMessagesKey, accumulatedUIMessages);
                } // end if (trigger !== "action")

                // ── No-op turn ──────────────────────────────────────────
                //
                // A submit that added no new user message and leaves the model
                // chain ending on an assistant message has nothing to answer —
                // calling the model would prefill its own last reply. Keyed on
                // the model tail, so a `tool`-terminated chain (a merged tool
                // approval) still runs.
                // A channel delivery the run decided not to turn into a turn: a stale
                // interaction callback (no pending tool call matched) or an event for
                // a connector this agent does not list. Nothing to answer either way.
                const isDroppedChannelDelivery =
                  droppedStaleInteraction ||
                  droppedEmptyMessage ||
                  droppedUnknownConnector ||
                  droppedIdleControl;
                // A resolved interaction is never a no-op: the assistant may already have text after
                // the pending call, so the lane ends on an assistant message, but the model has not
                // seen the decision yet.
                const isNoOpTurn =
                  isDroppedChannelDelivery ||
                  (!isAction &&
                    !splicedHandoverPartial &&
                    !resumingHandover &&
                    !channelInteractionResolved &&
                    currentWirePayload.trigger === "submit-message" &&
                    turnNewUIMessages.length === 0 &&
                    accumulatedMessages[accumulatedMessages.length - 1]?.role === "assistant");

                if (isNoOpTurn) {
                  msgSub?.off();
                  turnControlSub?.off();
                  if (channelTurnRan) lastChannelTurnEndedAt = Date.now();
                  clearChannelWorking();
                  if (channelLifecycleStarted) {
                    await channelLifecycle.report(channelConn, "idle", {
                      ...channelTurnCtx(wireChannelEvent, channelHandle),
                      firstTurn: false,
                    });
                  }
                  if (!isDroppedChannelDelivery) {
                    logger.warn("chat.agent: turn added no new user message; skipping the model", {
                      chatId: currentWirePayload.chatId,
                      messageId: currentWirePayload.messageId,
                    });
                  }
                  settleRecoveredTurn(currentWirePayload);
                  await writeTurnCompleteChunk(currentWirePayload.chatId);
                  // Not a turn — don't consume an iteration.
                  turn--;
                }

                // ── Action result handling ──────────────────────────────
                // For action turns, skip the turn machinery entirely.
                // If `onAction` returned a stream / string / UIMessage,
                // pipe it as the response. Either way, emit
                // `trigger:turn-complete` and then fall through to the
                // wait-for-next-message logic (shared with message turns).
                // The turn counter is decremented so the next iteration
                // sees the same `turn` value — actions don't count.
                if (isAction) {
                  if (isActionTurn(actionResult)) {
                    if (actionResult.message !== undefined) {
                      const asked: TUIMessage = (
                        typeof actionResult.message === "string"
                          ? {
                              id: generateMessageId(),
                              role: "user",
                              parts: [{ type: "text", text: actionResult.message }],
                            }
                          : actionResult.message.id
                            ? actionResult.message
                            : { ...actionResult.message, id: generateMessageId() }
                      ) as TUIMessage;
                      accumulatedUIMessages = [...accumulatedUIMessages, asked];
                      accumulatedMessages = [
                        ...accumulatedMessages,
                        ...(await toModelMessages([asked])),
                      ];
                      locals.set(chatCurrentUIMessagesKey, accumulatedUIMessages);
                      actionChangedHistory = true;
                    }
                    // Persist the edit before the turn starts, so a turn that is
                    // cancelled or runs out of memory continues from the edited
                    // history rather than from the snapshot the edit replaced.
                    // The turn then does its own hooks, completion and snapshot.
                    if (actionChangedHistory) {
                      await writeSnapshotOutsideTurn("action", { turn, clientData });
                    }
                    actionTurn = true;
                    turnIsActionTurn = true;
                    if (boundTurn && channelConn) {
                      channelTurnRan = true;
                      await startChannelLifecycle();
                    }
                  } else if (actionResult !== undefined) {
                    throw new Error(
                      "chat.agent: onAction returned a value. An action is a state edit; to answer " +
                        "after the edit, return chat.turn() and a turn runs on the edited history. " +
                        "Returning a StreamTextResult, string or UIMessage is no longer supported."
                    );
                  } else {
                    msgSub?.off();
                    turnControlSub?.off();
                    if (actionChangedHistory) {
                      await writeSnapshotOutsideTurn("action", { turn, clientData });
                    }
                    await writeTurnCompleteChunk(currentWirePayload.chatId);
                    // Don't consume a turn iteration — actions aren't turns.
                    turn--;
                  }
                }

                // A no-op turn skips this block, and with it `followSessionPin`:
                // there is nothing to answer, so nothing to hand over.
                if ((!isAction || actionTurn) && !isNoOpTurn) {
                  // A continued turn keeps the previous run's turn-start save: saving the
                  // reply so far would make a reload replay its chunks on top of it.
                  if (!hydrateMessages && !resumingHandover) {
                    chatDeferBeforeOutput(
                      saveTranscript({
                        reason: "turn-start",
                        messages: accumulatedUIMessages,
                        turn,
                        trigger: storageTrigger(currentWirePayload.trigger),
                        clientData,
                        lastOutEventId: lastSnapshotOutEventId,
                        skipIfUnchanged: true,
                        carryInCursor: true,
                      }).catch((error) => {
                        logger.warn(
                          "chat.agent: turn-start transcript write failed; a reload mid-answer may not show the message being answered",
                          {
                            error: error instanceof Error ? error.message : String(error),
                            sessionId: sessionIdForSnapshot,
                          }
                        );
                      })
                    );
                  }

                  // Mint a scoped public access token once per turn, reused for
                  // onChatStart, onTurnStart and onTurnComplete.
                  const currentRunId = ctx.run.id;
                  let turnAccessToken = "";
                  if (currentRunId) {
                    try {
                      turnAccessToken = await auth.createPublicToken({
                        scopes: {
                          read: {
                            runs: currentRunId,
                            sessions: payload.chatId,
                          },
                          write: {
                            inputStreams: currentRunId,
                            sessions: payload.chatId,
                          },
                        },
                        expirationTime: chatAccessTokenTTL,
                      });
                    } catch {
                      // Token creation failed
                    }
                  }

                  // Fire onChatStart on the very first message of a chat
                  // (across the chat's entire lifetime). Gated on
                  // `!couldHavePriorState` so it does NOT re-fire on
                  // continuation runs (post-`endRun`, post-waitpoint-timeout)
                  // or on OOM-retry attempts. Customers put one-time
                  // chat-setup work in `onChatStart` (e.g. create the Chat
                  // DB row, init user context) and that contract relies on
                  // it firing exactly once per chat.
                  if (turn === 0 && onChatStart && !couldHavePriorState) {
                    await tracer.startActiveSpan(
                      "onChatStart()",
                      async () => {
                        await withChatWriter(async (writer) => {
                          await onChatStart({
                            ctx,
                            chatId: currentWirePayload.chatId,
                            messages: accumulatedMessages,
                            clientData,
                            runId: currentRunId,
                            chatAccessToken: turnAccessToken,
                            continuation,
                            previousRunId,
                            preloaded,
                            writer,
                          });
                        });
                      },
                      {
                        attributes: {
                          [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onStart",
                          [SemanticInternalAttributes.COLLAPSED]: true,
                          "chat.id": currentWirePayload.chatId,
                          "chat.messages.count": accumulatedMessages.length,
                          "chat.continuation": continuation,
                          "chat.preloaded": preloaded,
                          ...(previousRunId ? { "chat.previous_run_id": previousRunId } : {}),
                        },
                      }
                    );
                  }

                  // Fire onTurnStart before running user code — persist messages
                  // so a mid-stream page refresh still shows the user's message.
                  // Not again for a continued turn: it fired in the run that started it.
                  if (onTurnStart && !resumingHandover) {
                    await tracer.startActiveSpan(
                      "onTurnStart()",
                      async () => {
                        await withChatWriter(async (writer) => {
                          await onTurnStart({
                            ctx,
                            chatId: currentWirePayload.chatId,
                            messages: accumulatedMessages,
                            uiMessages: accumulatedUIMessages,
                            turn,
                            runId: currentRunId,
                            chatAccessToken: turnAccessToken,
                            clientData,
                            continuation,
                            previousRunId,
                            preloaded,
                            previousTurnUsage,
                            totalUsage: cumulativeUsage,
                            writer,
                          });
                        });

                        // Check if onTurnStart replaced messages (compaction or chat.history)
                        const turnStartOverride = locals.get(chatOverrideMessagesKey);
                        if (turnStartOverride) {
                          locals.set(chatOverrideMessagesKey, undefined);
                          accumulatedUIMessages = [...turnStartOverride] as TUIMessage[];
                          accumulatedMessages = await toModelMessages(
                            turnStartOverride,
                            turnStartOverride
                          );
                          laneCompacted = false;
                          laneInjections = [];
                          locals.set(chatCurrentUIMessagesKey, accumulatedUIMessages);
                        }
                      },
                      {
                        attributes: {
                          [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onStart",
                          [SemanticInternalAttributes.COLLAPSED]: true,
                          "chat.id": currentWirePayload.chatId,
                          "chat.turn": turn + 1,
                          "chat.messages.count": accumulatedMessages.length,
                          "chat.trigger": currentWirePayload.trigger,
                          "chat.continuation": continuation,
                          "chat.preloaded": preloaded,
                          ...(previousRunId ? { "chat.previous_run_id": previousRunId } : {}),
                        },
                      }
                    );
                  }

                  if (!resumingHandover) {
                    await followSessionPin(currentWirePayload.chatId, versionSkew);
                  }

                  // chat.requestUpgrade() called in onTurnStart (or onValidateMessages) —
                  // skip run() and hand over to a fresh run on the new version. The
                  // successor picks the message up off session.in; the transport only
                  // keeps reading.
                  if (locals.get(chatUpgradeRequestedKey)) {
                    await writeUpgradeRequiredChunk();
                    return "exit";
                  }

                  // The turn's start work is done and the gate's pending set is known:
                  // append the turn-start marker behind the gate while run() sets up the
                  // model call, so it has normally landed when the first chunk is ready.
                  warmTurnStartMarker();

                  // Captured by the onFinish callback below — works even on abort/stop.
                  let capturedResponseMessage: TUIMessage | undefined;
                  let capturedFinishReason: FinishReason | undefined;

                  // Promise that resolves when the AI SDK's onFinish fires.
                  // On abort, the stream's cancel() handler calls onFinish
                  // asynchronously AFTER pipeChat resolves, so we must await
                  // this to avoid a race where we check capturedResponseMessage
                  // before it's been set.
                  let resolveOnFinish: () => void;
                  const onFinishPromise = new Promise<void>((r) => {
                    resolveOnFinish = r;
                  });
                  let onFinishAttached = false;
                  let runResult: unknown;

                  // Pure-text head-start: customer's step 1 IS the
                  // final response. Skip the user's `run` callback
                  // (no LLM call) and use the synthesized partial
                  // UIMessage as `capturedResponseMessage`. The post-
                  // turn flow (`onBeforeTurnComplete` →
                  // `onTurnComplete` → trigger:turn-complete) fires
                  // normally so persistence works.
                  const headStartIsFinal = locals.get(chatHandoverIsFinalKey);
                  const isHeadStartFinalTurn = turn === 0 && headStartIsFinal === true;
                  if (isHeadStartFinalTurn) {
                    locals.set(chatHandoverIsFinalKey, undefined); // consume once
                  }
                  locals.set(chatHandoverBoundHoldKey, false);
                  // Whether a bound `streamText` held the turn: see `holdOnHandoverApproval`.
                  let heldAtBoundCall = false;

                  /**
                   * Ends the turn on the handed-over message: it is the response, with no model
                   * call. A held step also asks the user: the browser already has the route's
                   * request for the calls it gated, and the agent asks about the step's other calls
                   * on the same message, so the user's answers complete it and the browser sends
                   * them.
                   */
                  const endTurnOnHandedOverMessage = () => {
                    const lastUI = accumulatedUIMessages[accumulatedUIMessages.length - 1];
                    if (lastUI && lastUI.role === "assistant") {
                      capturedResponseMessage = lastUI;
                      capturedFinishReason = locals.get(chatHandoverHeldKey)
                        ? "tool-calls"
                        : "stop";
                    }
                    managedResponse().seed(accumulatedUIMessages);
                    const heldStep = locals.get(chatHandoverHeldKey);
                    if (heldStep && lastUI?.role === "assistant") {
                      const response = managedResponse();
                      for (const chunk of heldApprovalChunks(
                        lastUI.id,
                        heldStep.asked,
                        heldStep.settled
                      )) {
                        response.write(chunk, false);
                      }
                    }
                  };

                  /**
                   * A bound `streamText` held the turn after the splice left the route's approvals
                   * in place: the lane and the saved message take the held form the splice would
                   * have given them, then the turn ends like any held step.
                   */
                  const holdSplicedHandover = () => {
                    const partial = splicedHandoverPartialAsHandedOver;
                    if (!partial) return false;
                    const step = holdHandoverStep(partial, true);
                    const spliced = locals.get(chatHandoverSplicedRunKey);
                    const replyId = spliced?.id ?? locals.get(chatHandoverMessageIdKey);
                    if (!spliced && replyId !== undefined) {
                      // The hydrated chain already had the reply, so nothing was spliced: its copy
                      // takes the held form, keeping what it finished and answered.
                      const at = accumulatedUIMessages.map((m) => m.id).lastIndexOf(replyId);
                      const held = synthesizeHandoverUIMessage(step.partial, replyId);
                      if (at !== -1 && held) {
                        accumulatedUIMessages[at] = reconcileHeldHandover(
                          accumulatedUIMessages[at]!,
                          held
                        ) as TUIMessage;
                      }
                    }
                    if (spliced) {
                      // When something replaced the lane's entries before `run`, they are left as
                      // they are and this lane keeps the route's approvals. That stays closed: the
                      // saved response is the held one, `spliced.run` is set to its held form below,
                      // and `replaceModelRun` finds the lane's tail different from it, so the lane
                      // is rebuilt from the UI lane, which holds the held message.
                      const start = accumulatedMessages.length - spliced.run.length;
                      if (
                        start >= 0 &&
                        spliced.run.every(
                          (message, i) => accumulatedMessages[start + i] === message
                        )
                      ) {
                        accumulatedMessages.splice(start, spliced.run.length, ...step.partial);
                      }
                      locals.set(chatHandoverSplicedRunKey, { id: spliced.id, run: step.partial });
                      const at = accumulatedUIMessages.map((m) => m.id).lastIndexOf(spliced.id);
                      const held = synthesizeHandoverUIMessage(step.partial, spliced.id);
                      if (at !== -1 && held) accumulatedUIMessages[at] = held as TUIMessage;
                    }
                    const status = heldReplyStatus(
                      accumulatedUIMessages,
                      replyId,
                      step.partial,
                      step.asked
                    );
                    locals.set(chatHandoverHeldKey, {
                      asked: status.asked,
                      settled: status.settled,
                    });
                    endTurnOnHandedOverMessage();
                    return true;
                  };

                  try {
                    // Drain any messages injected by background work (e.g. self-review from previous turn).
                    // Skip if the last message is a tool message — appending after it would
                    // prevent streamText from finding pending tool approvals (it checks
                    // the last message). The queued messages will be picked up by prepareStep
                    // at the next step boundary instead.
                    const lastAccumulated = accumulatedMessages[accumulatedMessages.length - 1];
                    const bgQueue = locals.get(chatBackgroundQueueKey);
                    if (bgQueue && bgQueue.length > 0 && lastAccumulated?.role !== "tool") {
                      const injected = bgQueue.splice(0);
                      accumulatedMessages.push(...injected);
                      laneInjections.push({
                        afterId: accumulatedUIMessages.at(-1)?.id ?? "",
                        messages: injected,
                      });
                    }

                    if (resumingHandover && stopController.signal.aborted) {
                      // Stopped during the handover: the reply ends where the previous
                      // run left it, and no model call is made.
                      const lastUI = accumulatedUIMessages[accumulatedUIMessages.length - 1];
                      if (lastUI && lastUI.role === "assistant") capturedResponseMessage = lastUI;
                      managedResponse().seed(accumulatedUIMessages);
                    } else if (isHeadStartFinalTurn) {
                      // The synthesized partial UIMessage IS the response.
                      // It was pushed to `accumulatedUIMessages` during the
                      // submit-message branch's splice; recover it as the
                      // last assistant.
                      endTurnOnHandedOverMessage();
                      // Don't call userRun. Don't pipe. Skip directly
                      // to the post-turn flow below.
                    } else {
                      const preparedMessages = await applyPrepareMessages(
                        accumulatedMessages,
                        "run"
                      );
                      const runMessages = channelDownloader
                        ? await resolveChannelFiles(preparedMessages, channelDownloader)
                        : preparedMessages;
                      // Channel observers for this turn are built before run(). The progress
                      // observer and the native reply stream are shared with a manual chat.pipe()
                      // inside run() through the turn tap and stay open across several pipes; the
                      // ack stream editor only rides the automatic pipe, because a manual pipe
                      // captures no response and posts no final reply that would supersede a
                      // partial edit. The finally of this turn stops all of them and clears the tap;
                      // the turn boundary ends the native stream.
                      if (channelConn) {
                        const observers: ChannelStreamEditor[] = [];
                        const tapObservers: ChannelStreamEditor[] = [];
                        if (
                          channelConn.delivery === "stream" &&
                          channelConn.stream &&
                          (wireChannelEvent || channelHandle)
                        ) {
                          const streamConnectorId = channelConn.id;
                          const opened = (ref: string) => {
                            if (sessionChannelBinding?.connectorId !== streamConnectorId) return;
                            sessionChannelBinding = { ...sessionChannelBinding, stream: ref };
                            if (hydrateMessages) return;
                            void saveTranscript({
                              reason: "turn-start",
                              messages: accumulatedUIMessages,
                              turn,
                              trigger: storageTrigger(currentWirePayload.trigger),
                              clientData,
                              lastOutEventId: lastSnapshotOutEventId,
                              skipIfUnchanged: true,
                              carryInCursor: true,
                            }).catch((error) => {
                              logger.warn("chat.agent: saving the open reply stream failed", {
                                error: error instanceof Error ? error.message : String(error),
                              });
                            });
                          };
                          try {
                            channelReplyStream =
                              channelConn.stream({
                                ...channelTurnCtx(wireChannelEvent, channelHandle),
                                opened,
                              }) ?? undefined;
                          } catch (streamError) {
                            logger.warn("chat.agent: channel stream() threw; posting the reply", {
                              error: streamError,
                            });
                          }
                        }
                        if (channelReplyStream) {
                          const replyObserver = makeChannelReplyStreamObserver(channelReplyStream);
                          observers.push(replyObserver);
                          tapObservers.push(replyObserver);
                        } else if (
                          wireChannelEvent &&
                          channelConn.send &&
                          channelConn.delivery === "stream" &&
                          channelAckRef
                        ) {
                          observers.push(
                            makeChannelStreamEditor(
                              channelConn,
                              wireChannelEvent,
                              channelAckRef,
                              channelHandle
                            )
                          );
                        }
                        if (channelConn.progress && (wireChannelEvent || channelHandle)) {
                          const progressObserver = makeChannelProgressObserver(
                            channelConn,
                            wireChannelEvent,
                            channelHandle
                          );
                          observers.push(progressObserver);
                          tapObservers.push(progressObserver);
                        }
                        if (tapObservers.length > 0) {
                          const tapObserver = composeChannelObservers(tapObservers);
                          locals.set(chatTurnChannelTapKey, (stream) =>
                            stream.pipeThrough(
                              makeChannelStreamTap(tapObserver, { stopOnEnd: false })
                            )
                          );
                        }
                        if (observers.length > 0) {
                          channelStreamEditor = composeChannelObservers(observers);
                        }
                      }
                      let runError: { error: unknown } | undefined;
                      // From here until the first bound `streamText` that runs the step, a bound
                      // call may hold it.
                      locals.set(chatHandoverPendingPartialKey, splicedHandoverPartialAsHandedOver);
                      try {
                        runResult = await userRun({
                          ...restWire,
                          // A turn requested by chat.turn() is not the action itself:
                          // a run() that short-circuits on "action" must still answer.
                          ...(actionTurn ? { trigger: "action-turn" as const } : {}),
                          messages: runMessages,
                          clientData,
                          continuation,
                          previousRunId,
                          preloaded,
                          previousTurnUsage,
                          totalUsage: cumulativeUsage,
                          ctx,
                          tools: locals.get(chatResolvedToolsKey) ?? {},
                          signal: combinedSignal,
                          cancelSignal,
                          stopSignal,
                          streamText: createBoundStreamText(
                            promptRegistry,
                            agentSystem,
                            agentCacheControl,
                            agentSystemProviderOptions
                          ),
                          channel: channelSurface,
                        } as any);
                      } catch (error) {
                        runError = { error };
                      }
                      locals.set(chatHandoverPendingPartialKey, undefined);
                      locals.set(chatHandoverRanStepKey, undefined);
                      // Held by the bound `streamText`, whether or not `run` let its error through.
                      heldAtBoundCall =
                        locals.get(chatHandoverBoundHoldKey) === true && holdSplicedHandover();
                      if (runError && !heldAtBoundCall) throw runError.error;
                    }

                    // Auto-pipe if the run function returned a StreamTextResult or similar,
                    // but only if pipeChat() wasn't already called manually during this turn.
                    // We call toUIMessageStream ourselves to attach onFinish for response capture.
                    // Pass originalMessages so the AI SDK reuses message IDs across turns
                    // (e.g. for tool approval continuations / HITL flows).
                    if (
                      !heldAtBoundCall &&
                      (locals.get(chatPipeCountKey) ?? 0) === 0 &&
                      isUIMessageStreamable(runResult)
                    ) {
                      onFinishAttached = true;
                      const resolvedOptions = resolveUIMessageStreamOptions();
                      // For action turns, don't pass originalMessages: the response
                      // should always be a fresh assistant message, not a continuation
                      // of whatever trailing assistant was left after chat.history
                      // mutations.
                      const isActionTurn = currentWirePayload.trigger === "action";
                      const uiStream = runResult.toUIMessageStream({
                        ...resolvedOptions,
                        // Pass originalMessages so the AI SDK reuses message IDs across
                        // turns (e.g. for tool approval continuations / HITL flows).
                        // Omit for action turns to force a fresh response ID.
                        ...(isActionTurn ? {} : { originalMessages: accumulatedUIMessages }),
                        // Always provide generateMessageId so the start chunk carries a
                        // messageId. Without this, the frontend and backend generate IDs
                        // independently and they won't match for ID-based dedup.
                        generateMessageId: resolvedOptions.generateMessageId ?? generateMessageId,
                        onError: (error: unknown) => {
                          channelStreamError ??= error;
                          return resolvedOptions.onError
                            ? resolvedOptions.onError(error)
                            : uiStreamErrorText(error);
                        },
                        onFinish: ({
                          responseMessage,
                          finishReason,
                        }: {
                          responseMessage: UIMessage;
                          finishReason?: FinishReason;
                        }) => {
                          capturedResponseMessage = responseMessage as TUIMessage;
                          capturedPartialResponse = responseMessage as TUIMessage;
                          capturedFinishReason = finishReason;
                          resolveOnFinish!();
                        },
                      });
                      // The automatic pipe feeds every observer (progress and the ack stream editor)
                      // itself; the manual tap is cleared so pipeChat does not feed progress twice.
                      locals.set(chatTurnChannelTapKey, undefined);
                      const streamForPipe: typeof uiStream =
                        channelStreamEditor && uiStream instanceof ReadableStream
                          ? uiStream.pipeThrough(makeChannelStreamTap(channelStreamEditor))
                          : uiStream;
                      // A channel delivery's reply posts back through the delivery, which the
                      // continuing run wouldn't have: that turn finishes on this run.
                      armedHandover = channelWireEvent
                        ? undefined
                        : armTurnHandover(turnHandover, combinedSignal);
                      await pipeChat(
                        tapUIMessageChunks(streamForPipe, turnBufferedChunks),
                        {
                          signal: armedHandover?.signal ?? combinedSignal,
                          spanName: "stream response",
                        },
                        { originalMessages: isActionTurn ? undefined : accumulatedUIMessages }
                      );
                    }
                  } catch (error) {
                    // A stop aborts with a string reason, which the managed pipe
                    // rethrows as-is. Match the reason itself so a real failure
                    // after a stop is still reported.
                    if (
                      (error instanceof Error && error.name === "AbortError") ||
                      (combinedSignal.aborted && error === combinedSignal.reason)
                    ) {
                      if (runSignal.aborted) {
                        return "exit"; // Full run cancellation — exit
                      }
                      // Stop generation, or a handover — fall through
                    } else {
                      throw error;
                    }
                  } finally {
                    turnHandover.handOver = undefined;
                    msgSub?.off();
                    turnControlSub?.off();
                    locals.set(chatTurnChannelTapKey, undefined);
                    await channelStreamEditor?.stop();
                  }

                  // Handed over at a step boundary. The turn is not complete: no
                  // `onTurnComplete`, no transcript save, no turn-complete record.
                  const handedOverAfterSteps = armedHandover?.afterSteps();
                  if (handedOverAfterSteps !== undefined && !runSignal.aborted) {
                    await awaitDeferredWork();
                    const handedOverMessageId = (
                      await locals.get(chatManagedResponseKey)?.snapshot()
                    )?.id;
                    turnSpan.setAttribute("chat.handover.steps", handedOverAfterSteps);
                    const continuingRunId = await finishHandedOverTurn(
                      currentWirePayload.chatId,
                      {
                        afterSteps: handedOverAfterSteps,
                        ...(handedOverMessageId ? { messageId: handedOverMessageId } : {}),
                      },
                      cleanedIncomingMessages.at(-1)?.id ??
                        (resumingHandover ? resumedAnsweredId : undefined)
                    );
                    if (continuingRunId)
                      turnSpan.setAttribute("chat.handover.toRun", continuingRunId);
                    return "exit";
                  }

                  // Wait for onFinish to fire — on abort this may resolve slightly
                  // after pipeChat, since the stream's cancel() handler is async.
                  // Race with a timeout so a stop-abort that prevents onFinish from
                  // firing doesn't hang the turn loop indefinitely.
                  if (onFinishAttached) {
                    await Promise.race([
                      onFinishPromise,
                      new Promise<void>((r) => setTimeout(r, 2_000)),
                    ]);
                  }

                  /**
                   * A stream-level failure (an `error` chunk) is the turn's finish
                   * reason. A step rejected before the model runs (an invalid prompt,
                   * a throwing `prepareStep`) ends the stream with one but no finish
                   * reason of its own, or the previous step's. Tool errors do not
                   * count: they are `tool-input-error` / `tool-output-error` parts
                   * that go back to the model, and the turn finishes normally.
                   */
                  // Looked up once per turn; the buffer is only scanned again from
                  // `errorScanLength` on, in case a chunk lands after this point.
                  const errorScanLength = turnBufferedChunks.length;
                  const earlyErrorChunk = turnBufferedChunks.find(isErrorUIMessageChunk);
                  if (earlyErrorChunk) {
                    capturedFinishReason = "error";
                  }

                  capturedResponseMessage =
                    ((await locals.get(chatManagedResponseKey)?.snapshot()) as
                      | TUIMessage
                      | undefined) ?? capturedResponseMessage;
                  if (capturedResponseMessage) capturedPartialResponse = capturedResponseMessage;

                  // Capture token usage from the streamText result (if available).
                  // totalUsage is a PromiseLike that resolves after the stream is consumed.
                  // Race with a 2s timeout — on stop-abort the AI SDK's totalUsage
                  // promise can hang indefinitely (the underlying provider stream
                  // never reports final usage), which would block the turn loop
                  // from ever firing onTurnComplete / writeTurnComplete.
                  let turnUsage: LanguageModelUsage | undefined;
                  let lastStepUsage: LanguageModelUsage | undefined;
                  if (
                    runResult != null &&
                    typeof (runResult as any).totalUsage?.then === "function"
                  ) {
                    try {
                      turnUsage = (await Promise.race([
                        (runResult as any).totalUsage,
                        new Promise<undefined>((r) => setTimeout(() => r(undefined), 2_000)),
                      ])) as LanguageModelUsage | undefined;
                    } catch {
                      /* non-fatal — usage capture failed */
                    }
                  }
                  lastStepUsage = await readLastStepUsage(runResult);
                  if (turnUsage) {
                    cumulativeUsage = addUsage(cumulativeUsage, turnUsage);
                    previousTurnUsage = turnUsage;

                    // Add usage attributes to the turn span
                    if (turnUsage.inputTokens != null) {
                      turnSpan.setAttribute("gen_ai.usage.input_tokens", turnUsage.inputTokens);
                    }
                    if (turnUsage.outputTokens != null) {
                      turnSpan.setAttribute("gen_ai.usage.output_tokens", turnUsage.outputTokens);
                    }
                    if (turnUsage.totalTokens != null) {
                      turnSpan.setAttribute("gen_ai.usage.total_tokens", turnUsage.totalTokens);
                    }
                    if (cumulativeUsage.totalTokens != null) {
                      turnSpan.setAttribute(
                        "gen_ai.usage.cumulative_total_tokens",
                        cumulativeUsage.totalTokens
                      );
                    }
                    if (cumulativeUsage.inputTokens != null) {
                      turnSpan.setAttribute(
                        "gen_ai.usage.cumulative_input_tokens",
                        cumulativeUsage.inputTokens
                      );
                    }
                    if (cumulativeUsage.outputTokens != null) {
                      turnSpan.setAttribute(
                        "gen_ai.usage.cumulative_output_tokens",
                        cumulativeUsage.outputTokens
                      );
                    }
                  }

                  // Check if run() (e.g. via prepareStep or chat.history) replaced messages
                  // during this turn. The updated messages become the new base, and the
                  // response gets appended on top.
                  const runOverride = locals.get(chatOverrideMessagesKey);
                  if (runOverride) {
                    locals.set(chatOverrideMessagesKey, undefined);
                    accumulatedUIMessages = [...runOverride] as TUIMessage[];
                    /**
                     * Steers the drain consumed are left out of the rebuild and
                     * appended by the reconciliation below instead, so the lane
                     * gets the form the model actually received rather than a
                     * reconversion of the UI message, and gets it once. A steer
                     * the edit removed is dropped from the pending list too, so
                     * the edit is honoured.
                     */
                    const overrideIds = new Set(runOverride.map((m) => m.id));
                    const pending = (locals.get(chatPendingSteerKey) ?? []).filter((e) =>
                      overrideIds.has(e.ui.id)
                    );
                    locals.set(chatPendingSteerKey, pending);
                    const pendingIds = new Set(pending.map((e) => e.ui.id));
                    accumulatedMessages = await toModelMessages(
                      runOverride.filter((m) => !pendingIds.has(m.id))
                    );
                    laneCompacted = false;
                    laneInjections = [];
                    locals.set(chatCurrentUIMessagesKey, accumulatedUIMessages);
                  }

                  // Check if compaction set a model-only override (preserves UI messages).
                  // Apply compactUIMessages/compactModelMessages callbacks if configured.
                  const modelOnlyOverride = locals.get(chatOverrideModelMessagesKey);
                  const responseCompaction = modelOnlyOverride
                    ? locals.get(chatCompactionStateKey)
                    : undefined;
                  // Capture the original assistant before compactUIMessages can remove it.
                  const originalResponse =
                    responseCompaction && capturedResponseMessage
                      ? accumulatedUIMessages.find((m) => m.id === capturedResponseMessage?.id)
                      : undefined;
                  if (modelOnlyOverride) {
                    const compactionSummary = locals.get(chatCompactionStateKey)?.summary ?? "";
                    const taskCompactionConfig = locals.get(chatAgentCompactionKey);
                    locals.set(chatOverrideModelMessagesKey, undefined);

                    const compactEvent: CompactMessagesEvent<TUIMessage> = {
                      summary: compactionSummary,
                      uiMessages: accumulatedUIMessages,
                      modelMessages: accumulatedMessages,
                      chatId: currentWirePayload.chatId,
                      turn,
                      clientData,
                      source: "inner",
                    };

                    // Apply model messages: callback or default (use override)
                    accumulatedMessages = taskCompactionConfig?.compactModelMessages
                      ? await taskCompactionConfig.compactModelMessages(compactEvent)
                      : modelOnlyOverride;
                    laneCompacted = true;
                    laneInjections = [];

                    // Apply UI messages: callback or default (preserve all)
                    if (taskCompactionConfig?.compactUIMessages) {
                      accumulatedUIMessages = (await taskCompactionConfig.compactUIMessages(
                        compactEvent
                      )) as TUIMessage[];
                    }
                  }

                  // Determine if the user stopped generation this turn (not a full run cancel).
                  const wasStopped = stopController.signal.aborted && !runSignal.aborted;

                  // Give the model accumulator the steering messages the drain
                  // consumed. Appended, never reconverted from the UI lane, so a
                  // model-only compaction summary set just above survives; and done
                  // before the response is appended so the order stays
                  // steer-then-answer. Outside the `capturedResponseMessage`
                  // branches below, so a turn that captured no response is covered.
                  const steerTailThisTurn = reconcilePendingSteer({
                    turnNew: turnNewModelMessages,
                    response: capturedResponseMessage,
                  }).reduce((n, e) => n + e.model.length, 0);

                  // Append the assistant's response (partial or complete) to the accumulator.
                  // The onFinish callback fires even on abort/stop, so partial responses
                  // from stopped generation are captured correctly.
                  let rawResponseMessage: TUIMessage | undefined;
                  let responseWasSkipped = false;
                  if (capturedResponseMessage) {
                    // Keep the raw message before cleanup for users who want custom handling
                    rawResponseMessage = capturedResponseMessage;
                    // Clean up aborted parts (streaming tool calls, reasoning) when stopped
                    if (wasStopped) {
                      capturedResponseMessage = cleanupAbortedParts(capturedResponseMessage);
                    }
                    // Ensure the response message has an ID (the stream's onFinish
                    // may produce a message with an empty ID since IDs are normally
                    // assigned by the frontend's useChat).
                    if (!capturedResponseMessage.id) {
                      capturedResponseMessage = {
                        ...capturedResponseMessage,
                        id: generateMessageId(),
                      };
                    }
                    const responseHasContent = capturedResponseMessage.parts.some(
                      (part) => part.type !== "step-start"
                    );
                    if (responseHasContent) {
                      // Tool-approval continuations: the AI SDK reuses the trailing
                      // assistant's ID (via originalMessages) so the captured response
                      // carries the same ID as an existing message. Replace in place
                      // instead of pushing a duplicate. For action turns this never
                      // matches because originalMessages is omitted (fresh ID).
                      const existingIdx = capturedResponseMessage.id
                        ? accumulatedUIMessages.findIndex(
                            (m) => m.id === capturedResponseMessage!.id
                          )
                        : -1;
                      const previousAtIdx =
                        existingIdx !== -1 ? accumulatedUIMessages[existingIdx] : undefined;
                      if (existingIdx !== -1) {
                        accumulatedUIMessages[existingIdx] = capturedResponseMessage;
                      } else {
                        accumulatedUIMessages.push(capturedResponseMessage);
                      }
                      turnNewUIMessages.push(capturedResponseMessage);
                      locals.set(chatCurrentUIMessagesKey, accumulatedUIMessages);
                      try {
                        const responseForModel = responseAfterCompaction(
                          capturedResponseMessage,
                          responseCompaction?.baseResponseStepCount,
                          originalResponse
                        );
                        // Preserve the complete persistence response, including same-ID
                        // replacements whose old tool parts can contain new results.
                        // Convert prefix and suffix separately so each tool output is
                        // converted once, while only the suffix enters model context.
                        const responsePrefixMessages = responseCompaction
                          ? await toModelMessages([
                              stripProviderMetadata({
                                ...capturedResponseMessage,
                                parts: capturedResponseMessage.parts.slice(
                                  0,
                                  capturedResponseMessage.parts.length -
                                    responseForModel.parts.length
                                ),
                              }),
                            ])
                          : [];
                        const responseModelMessages = await toModelMessages([
                          stripProviderMetadata(responseForModel),
                        ]);
                        if (responseCompaction) {
                          // The summary already replaced the original response, including
                          // a same-ID approval/handover prefix. Replacing its old model run
                          // would miss and fall back to the full, uncompacted UI history.
                          accumulatedMessages.push(...responseModelMessages);
                          locals.set(chatHandoverSplicedRunKey, undefined);
                        } else if (existingIdx !== -1) {
                          const spliced = locals.get(chatHandoverSplicedRunKey);
                          const splicedRun =
                            spliced && previousAtIdx && spliced.id === previousAtIdx.id
                              ? spliced.run
                              : undefined;
                          const ok =
                            previousAtIdx !== undefined &&
                            (await replaceModelRun(
                              accumulatedMessages,
                              previousAtIdx,
                              capturedResponseMessage,
                              steerTailThisTurn,
                              splicedRun
                            ));
                          if (splicedRun) locals.set(chatHandoverSplicedRunKey, undefined);
                          if (!ok) {
                            logger.warn(
                              "chat.agent: replaced response not found at the model lane tail; reconverting the lane"
                            );
                            accumulatedMessages = await toModelMessages(
                              accumulatedUIMessages,
                              accumulatedUIMessages
                            );
                            laneCompacted = false;
                            laneInjections = [];
                          }
                        } else {
                          accumulatedMessages.push(...responseModelMessages);
                        }
                        turnNewModelMessages.push(
                          ...responsePrefixMessages,
                          ...responseModelMessages
                        );
                      } catch {
                        // Conversion failed — skip accumulation for this turn
                      }
                    } else {
                      responseWasSkipped = true;
                    }
                  }
                  if (capturedResponseMessage) {
                    responseCommitted = true;
                    capturedPartialResponse = capturedResponseMessage;
                    const errorChunk = (earlyErrorChunk ??
                      turnBufferedChunks.slice(errorScanLength).find(isErrorUIMessageChunk)) as
                      | { errorText?: string }
                      | undefined;
                    channelStreamErrorText = errorChunk?.errorText;
                    channelTurnText = channelTurnReplyText(turnBufferedChunks);
                    turnBufferedChunks.length = 0;
                  }

                  if (runSignal.aborted) return "exit";

                  // Await deferred background work (e.g. DB writes from onTurnStart)
                  // before firing hooks so they can rely on the work being done.
                  await awaitDeferredWork();

                  // Outer-loop compaction: runs between turns for single-step responses
                  // where prepareStep never fires (no tool calls = no step boundaries).
                  // Only triggers when: task has compaction configured, prepareStep didn't
                  // already compact this turn, and shouldCompact returns true.
                  const outerCompaction = locals.get(chatAgentCompactionKey);
                  const innerCompactionState = locals.get(chatCompactionStateKey);

                  if (outerCompaction && !innerCompactionState && turnUsage && !wasStopped) {
                    const contextUsage = lastStepUsage ?? turnUsage;
                    const shouldTrigger = await outerCompaction.shouldCompact({
                      messages: accumulatedMessages,
                      totalTokens: contextUsage.totalTokens,
                      inputTokens: contextUsage.inputTokens,
                      outputTokens: contextUsage.outputTokens,
                      usage: contextUsage,
                      turnUsage,
                      totalUsage: cumulativeUsage,
                      ...chatEventContext(),
                      source: "outer",
                    });

                    if (shouldTrigger) {
                      await tracer.startActiveSpan(
                        "context compaction (outer loop)",
                        async (compactionSpan) => {
                          const compactionId = generateMessageId();

                          const { waitUntilComplete } = chatStream.writer({
                            spanName: "stream compaction chunks",
                            collapsed: true,
                            execute: async ({ write, merge }) => {
                              write({
                                type: "data-compaction",
                                id: compactionId,
                                data: { status: "compacting", totalTokens: turnUsage.totalTokens },
                                transient: true,
                              });

                              const summary = await outerCompaction.summarize({
                                messages: accumulatedMessages,
                                usage: turnUsage,
                                totalUsage: cumulativeUsage,
                                ...chatEventContext(),
                                source: "outer",
                              });

                              // Apply compactModelMessages/compactUIMessages callbacks, or defaults.

                              const outerCompactEvent: CompactMessagesEvent<TUIMessage> = {
                                summary,
                                uiMessages: accumulatedUIMessages,
                                modelMessages: accumulatedMessages,
                                chatId: currentWirePayload.chatId,
                                turn,
                                clientData,
                                source: "outer",
                              };

                              // Model messages: callback or default (replace with summary)
                              accumulatedMessages = outerCompaction.compactModelMessages
                                ? await outerCompaction.compactModelMessages(outerCompactEvent)
                                : [
                                    {
                                      role: "assistant" as const,
                                      content: [
                                        {
                                          type: "text" as const,
                                          text: `[Conversation summary]\n\n${summary}`,
                                        },
                                      ],
                                    },
                                  ];

                              laneCompacted = true;
                              laneInjections = [];

                              // UI messages: callback or default (preserve all)
                              if (outerCompaction.compactUIMessages) {
                                accumulatedUIMessages = (await outerCompaction.compactUIMessages(
                                  outerCompactEvent
                                )) as TUIMessage[];
                              }

                              // Fire onCompacted hook
                              const onCompactedHook = locals.get(chatOnCompactedKey);
                              if (onCompactedHook) {
                                await onCompactedHook({
                                  ctx,
                                  summary,
                                  messages: accumulatedMessages,
                                  messageCount: accumulatedMessages.length,
                                  usage: turnUsage,
                                  totalTokens: turnUsage.totalTokens,
                                  inputTokens: turnUsage.inputTokens,
                                  outputTokens: turnUsage.outputTokens,
                                  stepNumber: -1, // outer loop, not a step
                                  ...chatEventContext(),
                                  writer: { write, merge },
                                });
                              }

                              compactionSpan.setAttribute(
                                "compaction.summary_length",
                                summary.length
                              );

                              write({
                                type: "data-compaction",
                                id: compactionId,
                                data: { status: "complete", totalTokens: turnUsage.totalTokens },
                                transient: true,
                              });
                            },
                          });
                          await waitUntilComplete();
                        },
                        {
                          attributes: {
                            [SemanticInternalAttributes.STYLE_ICON]: "tabler-scissors",
                            "compaction.total_tokens": turnUsage.totalTokens ?? 0,
                            "compaction.input_tokens": turnUsage.inputTokens ?? 0,
                            "compaction.message_count": accumulatedMessages.length,
                            "compaction.outer_loop": true,
                            "compaction.turn": turn,
                            ...(currentWirePayload.chatId
                              ? { "compaction.chat_id": currentWirePayload.chatId }
                              : {}),
                            ...accessoryAttributes({
                              items: [
                                { text: `${turnUsage.totalTokens ?? 0} tokens`, variant: "normal" },
                                { text: `${accumulatedMessages.length} msgs`, variant: "normal" },
                                { text: "outer loop", variant: "normal" },
                              ],
                              style: "codepath",
                            }),
                          },
                        }
                      );
                    }
                  }

                  const turnCompleteEvent = {
                    ctx,
                    chatId: currentWirePayload.chatId,
                    messages: accumulatedMessages,
                    uiMessages: accumulatedUIMessages,
                    newMessages: turnNewModelMessages,
                    newUIMessages: turnNewUIMessages,
                    responseMessage: capturedResponseMessage,
                    rawResponseMessage,
                    turn,
                    runId: currentRunId,
                    chatAccessToken: turnAccessToken,
                    clientData,
                    stopped: wasStopped,
                    continuation,
                    previousRunId,
                    preloaded,
                    usage: turnUsage,
                    totalUsage: cumulativeUsage,
                    finishReason: capturedFinishReason,
                  };

                  const beforeHookRevision = locals.get(chatManagedResponseKey)?.revision ?? 0;
                  let beforeHookHistoryEdited = false;
                  // Fire onBeforeTurnComplete — stream is still open so the hook
                  // can write custom chunks to the frontend (e.g. compaction progress).
                  if (onBeforeTurnComplete) {
                    await tracer.startActiveSpan(
                      "onBeforeTurnComplete()",
                      async () => {
                        await withChatWriter(async (writer) => {
                          await onBeforeTurnComplete({ ...turnCompleteEvent, writer });
                        });

                        // Check if the hook replaced messages (compaction or chat.history)
                        const override = locals.get(chatOverrideMessagesKey);
                        if (override) {
                          beforeHookHistoryEdited = true;
                          locals.set(chatOverrideMessagesKey, undefined);
                          accumulatedUIMessages = [...override] as TUIMessage[];
                          accumulatedMessages = await toModelMessages(override, override);
                          laneCompacted = false;
                          laneInjections = [];
                          locals.set(chatCurrentUIMessagesKey, accumulatedUIMessages);
                          // Update event so onTurnComplete sees compacted messages
                          turnCompleteEvent.messages = accumulatedMessages;
                          turnCompleteEvent.uiMessages = accumulatedUIMessages;
                        }
                      },
                      {
                        attributes: {
                          [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onComplete",
                          [SemanticInternalAttributes.COLLAPSED]: true,
                          "chat.id": currentWirePayload.chatId,
                          "chat.turn": turn + 1,
                        },
                      }
                    );
                  }

                  const editedResponse =
                    beforeHookHistoryEdited && capturedResponseMessage
                      ? accumulatedUIMessages.find(
                          (message) => message.id === capturedResponseMessage?.id
                        )
                      : undefined;
                  const finalManagedResponse = await locals
                    .get(chatManagedResponseKey)
                    ?.snapshot(
                      editedResponse
                        ? { message: editedResponse, from: beforeHookRevision }
                        : undefined
                    );
                  if (finalManagedResponse?.parts.some((part) => part.type !== "step-start")) {
                    const idx = accumulatedUIMessages.findIndex(
                      (m) => m.id === finalManagedResponse.id
                    );
                    const finalized = (
                      wasStopped ? cleanupAbortedParts(finalManagedResponse) : finalManagedResponse
                    ) as TUIMessage;
                    if (idx !== -1 || responseWasSkipped || !capturedResponseMessage) {
                      if (idx !== -1) accumulatedUIMessages[idx] = finalized;
                      else accumulatedUIMessages.push(finalized);
                      const deltaIdx = turnNewUIMessages.findIndex((m) => m.id === finalized.id);
                      if (deltaIdx !== -1) turnNewUIMessages[deltaIdx] = finalized;
                      else turnNewUIMessages.push(finalized);
                      capturedResponseMessage = finalized;
                      capturedPartialResponse = finalized;
                      turnCompleteEvent.responseMessage = finalized;
                      turnCompleteEvent.uiMessages = accumulatedUIMessages;
                      locals.set(chatCurrentUIMessagesKey, accumulatedUIMessages);
                    }
                  }

                  settleRecoveredTurn(currentWirePayload);

                  channelEgressLatches.open(currentWirePayload.chatId);
                  postTurnHookLatches.open(currentWirePayload.chatId);
                  // Write turn-complete control chunk — closes the frontend stream.
                  const turnCompleteResult = await writeTurnCompleteChunk(
                    currentWirePayload.chatId
                  );

                  // Tool calls that have not had controls posted yet; a resume with the rest still
                  // pending must not repost them or hide the answer text behind them.
                  const pendingToolCalls =
                    (wireChannelEvent || boundTurn) &&
                    channelConn?.send &&
                    turnCompleteEvent.responseMessage
                      ? pendingToolCallsInMessage(turnCompleteEvent.responseMessage).filter(
                          (call) => !channelRenderedToolCallIds.has(call.toolCallId)
                        )
                      : [];
                  const renderControls = !!(
                    (wireChannelEvent || boundTurn) &&
                    pendingToolCalls.length > 0 &&
                    channelConn?.renderInteraction
                  );

                  let channelErrorLine: string | undefined;
                  if (channelStreamErrorText && (wireChannelEvent || boundTurn)) {
                    logger.warn("chat.agent: channel turn ended on a model or stream error", {
                      errorText: channelStreamErrorText,
                    });
                    channelErrorLine = await channelTurnErrorMessage(channelConn, {
                      error:
                        channelStreamError instanceof Error
                          ? channelStreamError
                          : new Error(channelStreamErrorText),
                      partialText: channelTurnText?.trim() ?? "",
                      event: channelWireEvent?.event,
                      runId: ctx.run.id,
                      chatId: currentWirePayload.chatId,
                    });
                  }

                  let channelReplyDelivered = false;
                  if (channelReplyStream) {
                    const replyStream = channelReplyStream;
                    channelReplyStream = undefined;
                    try {
                      const ended = await replyStream.end({
                        stopped: turnCompleteEvent.stopped,
                        pending: renderControls,
                        ...(channelStreamErrorText
                          ? { errorText: channelErrorLine ?? CHANNEL_TURN_ERROR_MESSAGE }
                          : {}),
                      });
                      channelReplyDelivered = ended.delivered;
                    } catch (streamError) {
                      logger.warn("chat.agent: channel reply stream end failed", {
                        error: streamError,
                      });
                    } finally {
                      clearOpenReplyStream();
                    }
                  }

                  // Channel egress: map the turn's reply via outbound() and send it, editing the ack
                  // placeholder posted at turn start (previousRef). A failed send is retried; one that
                  // never lands is logged and the turn gets the error reaction. A manual-pipe turn has
                  // no responseMessage, so it opts out.
                  const finalChannelConn = channelConn;
                  if (
                    (wireChannelEvent || boundTurn) &&
                    finalChannelConn?.send &&
                    turnCompleteEvent.responseMessage
                  ) {
                    if (renderControls) {
                      for (const call of pendingToolCalls) {
                        channelRenderedToolCallIds.add(call.toolCallId);
                      }
                    }
                    const replyText =
                      channelTurnText && channelTurnText.trim().length > 0
                        ? channelTurnText
                        : channelReplyText(turnCompleteEvent.responseMessage);
                    // A model or stream error surfaces as an `error` chunk and an empty reply, not as a
                    // thrown turn. The mapper gets it on this one call, with the connector's error line
                    // standing in for an empty reply, so the placeholder never sits there as if the agent
                    // were still working. The error text itself stays on the run, not in the channel.
                    const finalReply: ChannelReply = {
                      // Prefer what this turn streamed; a resumed message carries earlier turns' text too.
                      // A failed turn always ends on the connector's error line, after any partial text.
                      text: channelErrorLine
                        ? replyText.trim().length > 0
                          ? `${replyText.trimEnd()}\n\n${channelErrorLine}`
                          : channelErrorLine
                        : replyText,
                      message: turnCompleteEvent.responseMessage,
                      final: true,
                      stopped: turnCompleteEvent.stopped,
                      ...(renderControls ? { pending: true } : {}),
                      ...(channelStreamErrorText
                        ? { error: new Error(channelStreamErrorText) }
                        : {}),
                    };
                    let outboundMessage: ChannelMessage | null = null;
                    if (!channelReplyDelivered) {
                      try {
                        outboundMessage = (finalChannelConn.outbound ?? defaultChannelOutbound)(
                          finalReply
                        );
                      } catch (outboundError) {
                        logger.warn(
                          "chat.agent: channel outbound failed; posting the plain reply",
                          {
                            error: outboundError,
                          }
                        );
                        outboundMessage = defaultChannelOutbound(finalReply) ?? {
                          text: "An unexpected error occurred",
                        };
                      }
                    }
                    const sendFinal = async (
                      message: ChannelMessage
                    ): Promise<{ ref?: string } | undefined> => {
                      for (let attempt = 1; ; attempt++) {
                        try {
                          const sent = await finalChannelConn.send!(message, {
                            event: wireChannelEvent?.event,
                            handle: channelHandle,
                            deliveryId: wireChannelEvent?.deliveryId,
                            previousRef: channelAckRef,
                            mode: finalChannelConn.delivery,
                            final: true,
                            bound: boundTurn,
                          });
                          channelFinalAnswerPosted = true;
                          return sent ?? {};
                        } catch (egressError) {
                          if (attempt >= CHANNEL_FINAL_SEND_ATTEMPTS || !channelAckRef) {
                            channelFinalSendFailed = true;
                            logger.error("chat.agent: channel egress send failed", {
                              error: egressError,
                              attempts: attempt,
                            });
                            return undefined;
                          }
                          logger.warn("chat.agent: channel egress send failed; retrying", {
                            error: egressError,
                            attempt,
                          });
                          await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
                        }
                      }
                    };
                    // A turn that pauses on a human decision often explains itself first (a summary,
                    // the steps so far) and then calls the tool. That text is the answer so far: post it
                    // as the placeholder edit, and post the controls as their own message after it.
                    if (renderControls && outboundMessage && (await sendFinal(outboundMessage))) {
                      channelAckRef = undefined;
                    }
                    const channelMessage = renderControls
                      ? finalChannelConn.renderInteraction!(
                          pendingToolCalls,
                          wireChannelEvent
                            ? {
                                event: wireChannelEvent.event,
                                deliveryId: wireChannelEvent.deliveryId,
                              }
                            : {}
                        )
                      : outboundMessage;
                    if (channelMessage) {
                      const controlsRef = (await sendFinal(channelMessage))?.ref;
                      if (
                        renderControls &&
                        controlsRef &&
                        sessionChannelBinding?.connectorId === finalChannelConn.id
                      ) {
                        sessionChannelBinding = {
                          ...sessionChannelBinding,
                          controls: {
                            ...sessionChannelBinding.controls,
                            ...Object.fromEntries(
                              pendingToolCalls.map((call) => [call.toolCallId, controlsRef])
                            ),
                          },
                        };
                      }
                    }
                  }

                  if (channelTurnRan) lastChannelTurnEndedAt = Date.now();
                  clearChannelWorking();
                  if (channelLifecycleStarted) {
                    const stillPending = turnCompleteEvent.responseMessage
                      ? pendingToolCallsInMessage(turnCompleteEvent.responseMessage).length > 0
                      : false;
                    await channelLifecycle.report(
                      channelConn,
                      locals.get(chatCloseRequestedKey)
                        ? "closed"
                        : stillPending
                          ? "waiting"
                          : "idle",
                      { ...channelTurnCtx(wireChannelEvent, channelHandle), firstTurn: false }
                    );
                  }

                  // Lifecycle reaction: turn done. Remove "working", mark "done".
                  if (wireChannelEvent && channelConn?.react) {
                    try {
                      if (channelWorkingReaction) {
                        await applyChannelReaction(channelConn, wireChannelEvent, {
                          name: channelWorkingReaction,
                          remove: true,
                        });
                      }
                      const outcomeReaction = await resolveReactionChoice(
                        channelStreamErrorText || channelFinalSendFailed
                          ? channelConn.reactions?.error
                          : channelConn.reactions?.done,
                        wireChannelEvent.event
                      );
                      if (outcomeReaction) {
                        await applyChannelReaction(channelConn, wireChannelEvent, {
                          name: outcomeReaction,
                        });
                      }
                    } catch (reactionError) {
                      logger.warn("chat.agent: channel done reaction failed", {
                        error: reactionError,
                      });
                    }
                  }
                  channelEgressLatches.settle(currentWirePayload.chatId);

                  // Fire onTurnComplete — stream is closed, use for persistence.
                  if (onTurnComplete) {
                    await tracer.startActiveSpan(
                      "onTurnComplete()",
                      async () => {
                        await onTurnComplete({
                          ...turnCompleteEvent,
                          lastEventId: turnCompleteResult?.lastEventId,
                        });

                        // Check if onTurnComplete replaced messages (compaction or chat.history)
                        const turnCompleteOverride = locals.get(chatOverrideMessagesKey);
                        if (turnCompleteOverride) {
                          locals.set(chatOverrideMessagesKey, undefined);
                          accumulatedUIMessages = [...turnCompleteOverride] as TUIMessage[];
                          accumulatedMessages = await toModelMessages(
                            turnCompleteOverride,
                            turnCompleteOverride
                          );
                          laneCompacted = false;
                          laneInjections = [];
                          locals.set(chatCurrentUIMessagesKey, accumulatedUIMessages);
                        }
                      },
                      {
                        attributes: {
                          [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onComplete",
                          [SemanticInternalAttributes.COLLAPSED]: true,
                          "chat.id": currentWirePayload.chatId,
                          "chat.turn": turn + 1,
                          "chat.stopped": wasStopped,
                          "chat.continuation": continuation,
                          "chat.preloaded": preloaded,
                          ...(previousRunId ? { "chat.previous_run_id": previousRunId } : {}),
                          "chat.messages.count": accumulatedMessages.length,
                          "chat.response.parts.count": capturedResponseMessage?.parts?.length ?? 0,
                          "chat.new_messages.count": turnNewUIMessages.length,
                          ...(turnUsage?.inputTokens != null
                            ? { "gen_ai.usage.input_tokens": turnUsage.inputTokens }
                            : {}),
                          ...(turnUsage?.outputTokens != null
                            ? { "gen_ai.usage.output_tokens": turnUsage.outputTokens }
                            : {}),
                          ...(turnUsage?.totalTokens != null
                            ? { "gen_ai.usage.total_tokens": turnUsage.totalTokens }
                            : {}),
                          ...(cumulativeUsage.totalTokens != null
                            ? {
                                "gen_ai.usage.cumulative_total_tokens": cumulativeUsage.totalTokens,
                              }
                            : {}),
                        },
                      }
                    );
                  }

                  // ── Snapshot write ─────────────────────────────────────
                  //
                  // Persist the post-turn accumulator so the next run boot
                  // can replay history without the wire shipping it. Skipped
                  // when `hydrateMessages` is registered — those customers
                  // own persistence and would never read this blob.
                  //
                  // AWAITED, not fire-and-forget: the agent may suspend (idle
                  // timeout) immediately after this point, and in-flight
                  // promises don't reliably complete on suspend. The user-
                  // visible turn already finished (the turn-complete chunk
                  // closed the response stream above), so the await delay
                  // only affects "when can the NEXT turn start," gated by
                  // user typing — not TTFC.
                  //
                  // `writeChatSnapshot` swallows errors internally; this
                  // outer try/catch is just belt-and-suspenders against
                  // tracer/span failures.
                  if (!hydrateMessages) {
                    try {
                      await tracer.startActiveSpan(
                        "snapshot.write",
                        async () => {
                          lastSnapshotOutEventId =
                            turnCompleteResult?.lastEventId ?? lastSnapshotOutEventId;
                          await saveTranscript({
                            reason: "turn-complete",
                            messages: accumulatedUIMessages,
                            turn,
                            trigger: storageTrigger(currentWirePayload.trigger),
                            clientData,
                            lastOutEventId: lastSnapshotOutEventId,
                            nonFinalIds:
                              wasStopped && capturedResponseMessage?.id
                                ? new Set([capturedResponseMessage.id])
                                : undefined,
                          });
                        },
                        {
                          attributes: {
                            [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onComplete",
                            [SemanticInternalAttributes.COLLAPSED]: true,
                            "chat.id": currentWirePayload.chatId,
                            "chat.turn": turn + 1,
                            "chat.messages.count": accumulatedUIMessages.length,
                          },
                        }
                      );
                    } catch (error) {
                      logger.warn(
                        "chat.agent: snapshot write failed; next run will replay further",
                        {
                          error: error instanceof Error ? error.message : String(error),
                          sessionId: sessionIdForSnapshot,
                        }
                      );
                    }
                  }
                  postTurnHookLatches.settle(currentWirePayload.chatId);
                } // end if (!isAction)

                // NOTE: We intentionally do NOT await deferred work from onTurnComplete here.
                // Promises deferred in onTurnComplete (e.g. background self-review via
                // chat.defer + chat.inject) run during the idle wait. If they complete
                // before the next message, their injected context is picked up in prepareStep.
                // The pre-onBeforeTurnComplete drain handles promises from onTurnStart/run().

                // Recovery-boot injection: drain remaining recovered turns
                // before any other source. `onRecoveryBoot` (or its default)
                // produced these from in-flight user messages on session.in
                // that the dead predecessor never acknowledged.
                if (bootInjectedQueue.length > 0) {
                  currentWirePayload = dispatchBootInjected();
                  return "continue";
                }

                // chat.requestUpgrade() was called — exit the loop; the handover
                // has already triggered a new run on the latest version.
                // chat.endRun() — same exit, no upgrade semantics.
                if (locals.get(chatCloseRequestedKey)) {
                  await performChatClose();
                  await reportChannelClosed();
                  return "exit";
                }

                if (locals.get(chatUpgradeRequestedKey) || locals.get(chatEndRunRequestedKey)) {
                  if (locals.get(chatUpgradeRequestedKey)) {
                    await persistUpgradeHandoff();
                  }
                  return "exit";
                }

                // The turn is over: stop listening for handover signals while idle. The
                // next turn listens again and gets the latest one first.
                stopTurnHandoverSignal?.();
                stopTurnHandoverSignal = undefined;

                // Wait for the next message — stay idle briefly, then suspend
                const effectiveIdleTimeout =
                  (metadata.get(IDLE_TIMEOUT_METADATA_KEY) as number | undefined) ??
                  idleTimeoutInSeconds;
                const effectiveTurnTimeout =
                  (metadata.get(TURN_TIMEOUT_METADATA_KEY) as string | undefined) ?? turnTimeout;

                const next = await messagesInput.waitWithIdleTimeout({
                  idleTimeoutInSeconds: effectiveIdleTimeout,
                  timeout: effectiveTurnTimeout,
                  spanName: "next message",
                  onSuspend: onChatSuspend
                    ? async () => {
                        await tracer.startActiveSpan(
                          "onChatSuspend()",
                          async () => {
                            await onChatSuspend({
                              phase: "turn",
                              ctx,
                              chatId: currentWirePayload.chatId,
                              runId: ctx.run.id,
                              turn,
                              messages: accumulatedMessages,
                              uiMessages: accumulatedUIMessages,
                              clientData,
                            });
                          },
                          {
                            attributes: {
                              [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onComplete",
                              [SemanticInternalAttributes.COLLAPSED]: true,
                              "chat.id": currentWirePayload.chatId,
                              "chat.suspend.phase": "turn",
                              "chat.turn": turn + 1,
                            },
                          }
                        );
                      }
                    : undefined,
                  onResume: onChatResume
                    ? async () => {
                        await tracer.startActiveSpan(
                          "onChatResume()",
                          async () => {
                            await onChatResume({
                              phase: "turn",
                              ctx,
                              chatId: currentWirePayload.chatId,
                              runId: ctx.run.id,
                              turn,
                              messages: accumulatedMessages,
                              uiMessages: accumulatedUIMessages,
                              clientData,
                            });
                          },
                          {
                            attributes: {
                              [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onStart",
                              [SemanticInternalAttributes.COLLAPSED]: true,
                              "chat.id": currentWirePayload.chatId,
                              "chat.resume.phase": "turn",
                              "chat.turn": turn + 1,
                            },
                          }
                        );
                      }
                    : undefined,
                });

                if (!next.ok) {
                  return "exit";
                }

                currentWirePayload = next.output as ChatTaskWirePayload<
                  TUIMessage,
                  inferSchemaIn<TClientDataSchema>
                >;

                // Close signal — exit the loop gracefully
                if (currentWirePayload.trigger === "close") {
                  await reportChannelClosed();
                  return "exit";
                }

                return "continue";
              },
              {
                attributes: turnAttributes,
              }
            );

            if (turnResult === "exit") return;
            // "continue" means proceed to next iteration
          } catch (turnError) {
            // Turn error handler: write an error chunk + turn-complete to the stream
            // so the client sees the error, then wait for the next message instead
            // of killing the entire run. This keeps the conversation alive.
            // Detach the turn's message handler first — left attached it would
            // eat the very message the wait below is waiting for.
            turnMsgSub?.off();
            turnControlSub?.off();
            if (
              turnError instanceof Error &&
              turnError.name === "AbortError" &&
              runSignal.aborted
            ) {
              channelEgressLatches.settle(currentWirePayload.chatId);
              postTurnHookLatches.settle(currentWirePayload.chatId);
              channelLifecycle.dispose();
              // Full run cancellation — exit immediately
              throw turnError;
            }
            channelEgressLatches.settle(currentWirePayload.chatId);

            // OOM errors must escape the turn loop so the task runtime can
            // honor `retry.outOfMemory.machine` (set on chat.agent via
            // `oomMachine`). Catching them here would keep the dead worker
            // alive and defeat the machine swap. Re-throw and let the
            // runtime dispatch the retry on a larger machine; recovery on
            // attempt 2 picks up via the standard continuation path
            // (same chatId / Session, accumulator rehydrates).
            if (turnError instanceof OutOfMemoryError) {
              throw turnError;
            }

            if (channelWireEvent && channelConn?.react) {
              try {
                if (channelWorkingReaction) {
                  await applyChannelReaction(channelConn, channelWireEvent, {
                    name: channelWorkingReaction,
                    remove: true,
                  });
                }
                const errorReaction = await resolveReactionChoice(
                  channelConn.reactions?.error,
                  channelWireEvent.event
                );
                if (errorReaction) {
                  await applyChannelReaction(channelConn, channelWireEvent, {
                    name: errorReaction,
                  });
                }
              } catch (reactionError) {
                logger.warn("chat.agent: channel error reaction failed", { error: reactionError });
              }
            }

            // The channel gets the connector's error line, never the error itself: the run keeps that.
            const channelErrorText =
              channelReplyStream || ((channelWireEvent || boundTurn) && channelConn?.send)
                ? await channelTurnErrorMessage(channelConn, {
                    error: turnError instanceof Error ? turnError : new Error(String(turnError)),
                    partialText: channelTurnText?.trim() ?? "",
                    event: channelWireEvent?.event,
                    runId: ctx.run.id,
                    chatId: currentWirePayload.chatId,
                  })
                : CHANNEL_TURN_ERROR_MESSAGE;
            let errorStreamDelivered = false;
            if (channelReplyStream) {
              const replyStream = channelReplyStream;
              channelReplyStream = undefined;
              try {
                const ended = await replyStream.end({
                  stopped: false,
                  pending: false,
                  errorText: channelErrorText,
                });
                errorStreamDelivered = ended.delivered;
              } catch (streamError) {
                logger.warn("chat.agent: channel reply stream end failed", {
                  error: streamError,
                });
              } finally {
                clearOpenReplyStream();
              }
            }

            if ((channelWireEvent || boundTurn) && channelConn?.send) {
              const errorPreviousRef = channelFinalAnswerPosted ? undefined : channelAckRef;
              const channelErrorMessageId =
                errorPreviousRef ?? channelWireEvent?.deliveryId ?? `channel-error-${turn}`;
              let errorMessage: ChannelMessage | null = null;
              try {
                errorMessage = (channelConn.outbound ?? defaultChannelOutbound)({
                  text: channelErrorText,
                  message: {
                    id: channelErrorMessageId,
                    role: "assistant",
                    parts: [{ type: "text", text: channelErrorText }],
                  } as UIMessage,
                  final: true,
                  stopped: false,
                  error: turnError,
                });
              } catch (outboundError) {
                logger.warn("chat.agent: channel error outbound failed; posting the plain error", {
                  error: outboundError,
                });
                errorMessage = { text: channelErrorText };
              }
              if (errorMessage && !errorStreamDelivered) {
                try {
                  await channelConn.send(errorMessage, {
                    event: channelWireEvent?.event,
                    handle: channelHandle,
                    deliveryId: channelWireEvent?.deliveryId,
                    previousRef: errorPreviousRef,
                    mode: channelConn.delivery,
                    final: true,
                    bound: boundTurn,
                  });
                } catch (egressError) {
                  logger.warn("chat.agent: channel error egress send failed", {
                    error: egressError,
                  });
                }
              }
            }

            if (channelTurnRan) lastChannelTurnEndedAt = Date.now();
            clearChannelWorking();
            if (channelLifecycleStarted) {
              await channelLifecycle.report(
                channelConn,
                locals.get(chatCloseRequestedKey) ? "closed" : "idle",
                {
                  ...channelTurnCtx(channelWireEvent, channelHandle),
                  firstTurn: false,
                }
              );
            }

            let errorTurnCompleteResult:
              | Awaited<ReturnType<typeof writeTurnCompleteChunk>>
              | undefined;
            try {
              await withChatWriter(async (writer) => {
                const errorText =
                  turnError instanceof Error && turnError.message
                    ? turnError.message
                    : "An unexpected error occurred";
                writer.write({ type: "error", errorText } as any);
              });
              // Signal turn complete so the client knows this turn is done
              postTurnHookLatches.open(currentWirePayload.chatId);
              errorTurnCompleteResult = await writeTurnCompleteChunk(currentWirePayload.chatId);
              // A later action's snapshot reuses this cursor, so it has to move
              // here too or that snapshot resumes from before the failed turn.
              lastSnapshotOutEventId =
                errorTurnCompleteResult?.lastEventId ?? lastSnapshotOutEventId;
            } catch {
              // Best-effort — if stream write fails, let the run continue anyway
            }

            // The submit-message merge into the accumulator may not have run
            // yet (a pre-run hook threw), so fold the wire message in for the
            // error event + snapshot — the cursor has already advanced past it,
            // so otherwise it survives in neither the snapshot nor the `.in` tail.
            const rawWireMessage = (currentWirePayload as { message?: TUIMessage }).message;
            const erroredWireMessage = rawWireMessage && cleanIncomingMessage(rawWireMessage);
            const erroredUIMessages =
              erroredWireMessage &&
              !accumulatedUIMessages.some((m) => m.id === erroredWireMessage.id)
                ? [...accumulatedUIMessages, erroredWireMessage]
                : accumulatedUIMessages;

            let partialResponse: TUIMessage | undefined =
              ((await locals.get(chatManagedResponseKey)?.snapshot()) as TUIMessage | undefined) ??
              capturedPartialResponse ??
              ((await assemblePartialFromChunks(turnBufferedChunks)) as TUIMessage | undefined);
            if (partialResponse) {
              partialResponse = cleanupAbortedParts(partialResponse);
            }

            let partialIdx = partialResponse?.id
              ? erroredUIMessages.findIndex((m) => m.id === partialResponse!.id)
              : -1;
            if (
              partialResponse &&
              capturedPartialResponse === undefined &&
              !locals.get(chatManagedResponseKey)?.continues(partialResponse.id) &&
              partialIdx !== -1
            ) {
              partialResponse = undefined;
              partialIdx = -1;
            }
            if (partialResponse && !partialResponse.id) {
              partialResponse = { ...partialResponse, id: generateMessageId() } as TUIMessage;
            }
            const includePartial = partialResponse != null && !responseCommitted;
            // What the stream left behind, by content. After `onTurnComplete` the
            // partial is still unfinished only if the message under its id is
            // byte-for-byte this: a clone keeps it partial, an edit finishes it.
            const partialFingerprint =
              includePartial && partialResponse ? fingerprintMessage(partialResponse) : undefined;
            let erroredUIMessagesWithPartial: TUIMessage[] = !includePartial
              ? erroredUIMessages
              : partialIdx === -1
                ? [...erroredUIMessages, partialResponse!]
                : (erroredUIMessages.map((m, i) =>
                    i === partialIdx ? partialResponse! : m
                  ) as TUIMessage[]);

            /**
             * Seeded from the per-turn list, not just the wire message and the
             * partial, so a steering message the drain consumed is reported too.
             * An app persisting from `newUIMessages` would otherwise lose the
             * instruction whenever the turn it steered went on to fail.
             */
            const buildErroredNew = (): TUIMessage[] => {
              const out: TUIMessage[] = [];
              const addUnique = (m?: TUIMessage) => {
                if (m && !out.some((existing) => existing.id === m.id)) out.push(m);
              };
              addUnique(erroredWireMessage);
              for (const m of (locals.get(chatTurnNewUIMessagesKey) ?? []) as TUIMessage[]) {
                addUnique(m);
              }
              if (includePartial) addUnique(partialResponse!);
              return out;
            };

            let erroredNewUIMessages: TUIMessage[] = buildErroredNew();

            let erroredNewModelMessages: ModelMessage[] = [];

            const reconciledSteer = reconcilePendingSteer({ response: partialResponse });

            if (!responseCommitted) {
              try {
                if (erroredNewUIMessages.length > 0) {
                  /**
                   * Built in order from the recorded forms rather than by
                   * converting the UI list, so a steer appears in the delta as
                   * the model received it (what `prepare` produced), matching the
                   * lane. The wire message and partial are converted as before.
                   */
                  erroredNewModelMessages = await toModelMessages(
                    erroredNewUIMessages.map(stripProviderMetadata)
                  );
                }
                if (erroredUIMessagesWithPartial !== accumulatedUIMessages) {
                  if (partialIdx === -1) {
                    const appended = erroredUIMessagesWithPartial.slice(
                      accumulatedUIMessages.length
                    );
                    accumulatedMessages.push(
                      ...(await toModelMessages(appended.map((m) => stripProviderMetadata(m))))
                    );
                  } else {
                    const ok = await replaceModelRun(
                      accumulatedMessages,
                      erroredUIMessages[partialIdx]!,
                      partialResponse!,
                      reconciledSteer.reduce((n, e) => n + e.model.length, 0)
                    );
                    if (!ok) {
                      logger.warn(
                        "chat.agent: replaced partial not found at the model lane tail; reconverting the lane"
                      );
                      accumulatedMessages = await toModelMessages(
                        erroredUIMessagesWithPartial,
                        erroredUIMessagesWithPartial
                      );
                      laneCompacted = false;
                      laneInjections = [];
                    }
                  }
                  accumulatedUIMessages = erroredUIMessagesWithPartial;
                  locals.set(chatCurrentUIMessagesKey, accumulatedUIMessages);
                }
              } catch {
                erroredNewModelMessages = [];
                erroredUIMessagesWithPartial = erroredUIMessages;
                erroredNewUIMessages = buildErroredNew().filter((m) => m !== partialResponse);
              }
            }

            // An earlier hook that set the history and then threw (which is one way
            // to get here) left its abandoned edit pending. Discard it before the
            // failed turn continues, so neither the error-path `onTurnComplete`
            // below nor the next turn's history reads mistake it for a real edit.
            locals.set(chatOverrideMessagesKey, undefined);

            if (onTurnComplete) {
              try {
                await tracer.startActiveSpan(
                  "onTurnComplete()",
                  async () => {
                    await onTurnComplete({
                      ctx,
                      chatId: currentWirePayload.chatId,
                      messages: accumulatedMessages,
                      uiMessages: erroredUIMessagesWithPartial,
                      newMessages: erroredNewModelMessages,
                      newUIMessages: erroredNewUIMessages,
                      responseMessage: partialResponse,
                      rawResponseMessage: partialResponse,
                      turn,
                      runId: ctx.run.id,
                      chatAccessToken: "",
                      // Parsed `clientData` isn't reliably in scope here (parsing
                      // may itself be the failure), and the raw metadata is the
                      // wrong shape — leave it undefined on the error path.
                      clientData: undefined,
                      stopped: false,
                      continuation,
                      previousRunId,
                      preloaded,
                      totalUsage: cumulativeUsage,
                      finishReason: "error",
                      error: turnError,
                      lastEventId: errorTurnCompleteResult?.lastEventId,
                    });

                    // The hook may edit the history here too (a failure record, a
                    // card the turn left open). Honour it the way the success path
                    // does, so the edit reaches the accumulator and the save below.
                    const errorTurnOverride = locals.get(chatOverrideMessagesKey);
                    if (errorTurnOverride) {
                      locals.set(chatOverrideMessagesKey, undefined);
                      // Convert first: a rejected conversion (a tool's `toModelOutput`
                      // can throw) must leave every lane on the history it had.
                      const overrideUIMessages = [...errorTurnOverride] as TUIMessage[];
                      const overrideModelMessages = await toModelMessages(
                        errorTurnOverride,
                        errorTurnOverride
                      );
                      erroredUIMessagesWithPartial = overrideUIMessages;
                      accumulatedUIMessages = overrideUIMessages;
                      accumulatedMessages = overrideModelMessages;
                      laneCompacted = false;
                      laneInjections = [];
                      locals.set(chatCurrentUIMessagesKey, accumulatedUIMessages);
                    }
                  },
                  {
                    attributes: {
                      [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onComplete",
                      [SemanticInternalAttributes.COLLAPSED]: true,
                      "chat.id": currentWirePayload.chatId,
                      "chat.turn": turn + 1,
                      "chat.errored": true,
                    },
                  }
                );
              } catch {
                // A throwing onTurnComplete on the error path must not crash
                // the run — keep the conversation alive for the next message.
                locals.set(chatOverrideMessagesKey, undefined);
              }
            }

            // Persist a snapshot so the failed turn's user message isn't
            // stranded. `writeTurnCompleteChunk` already advanced the `.in`
            // cursor past it (via the session-in-event-id header), and the
            // success-path snapshot write is skipped on error — without this
            // the next boot would resume past a message that exists in
            // neither the snapshot nor the replayable `.in` tail.
            if (!hydrateMessages) {
              try {
                await saveTranscript({
                  reason: "turn-error",
                  messages: erroredUIMessagesWithPartial,
                  turn,
                  trigger: storageTrigger(currentWirePayload.trigger),
                  clientData: turnClientData,
                  lastOutEventId: lastSnapshotOutEventId,
                  // The partial is non-final only while the message under its id is
                  // still what the stream left behind. A hook that replaced it (a
                  // closed card, a finished body) produced a final message.
                  nonFinalIds: partialStillUnfinished(
                    partialResponse,
                    partialFingerprint,
                    erroredUIMessagesWithPartial
                  ),
                });
              } catch (error) {
                logger.warn("chat.agent: error-path snapshot write failed", {
                  error: error instanceof Error ? error.message : String(error),
                  sessionId: sessionIdForSnapshot,
                });
              }
            }
            postTurnHookLatches.settle(currentWirePayload.chatId);

            if (locals.get(chatCloseRequestedKey)) {
              await performChatClose();
              return;
            }

            // chat.requestUpgrade() / chat.endRun() — exit after error turn too
            if (locals.get(chatUpgradeRequestedKey) || locals.get(chatEndRunRequestedKey)) {
              if (locals.get(chatUpgradeRequestedKey)) {
                await persistUpgradeHandoff();
              }
              return;
            }

            // Drain remaining recovered turns before idling — a thrown
            // recovered turn shouldn't strand the rest of the boot queue
            // until an unrelated live message arrives.
            if (bootInjectedQueue.length > 0) {
              currentWirePayload = dispatchBootInjected();
              continue;
            }

            stopTurnHandoverSignal?.();
            stopTurnHandoverSignal = undefined;

            // Wait for the next message — same as after a successful turn
            const effectiveIdleTimeout =
              (metadata.get(IDLE_TIMEOUT_METADATA_KEY) as number | undefined) ??
              idleTimeoutInSeconds;
            const effectiveTurnTimeout =
              (metadata.get(TURN_TIMEOUT_METADATA_KEY) as string | undefined) ?? turnTimeout;

            const next = await messagesInput.waitWithIdleTimeout({
              idleTimeoutInSeconds: effectiveIdleTimeout,
              timeout: effectiveTurnTimeout,
              spanName: "next message (after error)",
            });

            if (!next.ok) {
              return; // Timed out — end run gracefully
            }

            currentWirePayload = next.output as ChatTaskWirePayload<
              TUIMessage,
              inferSchemaIn<TClientDataSchema>
            >;

            // Same close check the success path makes. Without it a close
            // record that lands after a failed turn is consumed as if it were
            // a turn payload, and the loop runs on against a closed session.
            if (currentWirePayload.trigger === "close") {
              return;
            }
            // Continue to next iteration of the for loop
          } finally {
            stopTurnHandoverSignal?.();
            stopTurnHandoverSignal = undefined;
            turnMsgSub?.off();
            locals.set(chatManagedResponseActiveKey, false);
            await locals
              .get(chatManagedResponseKey)
              ?.close()
              .catch(() => {});
            turnControlSub?.off();
          }
        }
      } finally {
        // Safety net for a close requested on a path that exits without
        // reaching one of the loop's close checks (a turn timeout, an OOM
        // re-throw). `performChatClose` is idempotent, so the ordinary path
        // having already run it costs nothing here.
        // Any exit that skips a turn's own settle (an OOM re-throw, a throw from the turn's
        // error handler) leaves its post-turn latches open, and the module-level entries would
        // outlive this run and block the next one for the same chat. Settling is a no-op when
        // nothing is open, and runs first so a throwing close cannot skip it.
        channelEgressLatches.settle(currentWirePayload.chatId, "run-ended");
        postTurnHookLatches.settle(currentWirePayload.chatId, "run-ended");
        await performChatClose();
        // `stopSub` is registered post-preload so the close-during-preload
        // early-return path may exit before it ever attached. Guard the
        // cleanup so a missing subscription doesn't throw.
        stopSub?.off();
      }
    },
  });

  // Register clientDataSchema so the CLI converts it to JSONSchema
  // and stores it as payloadSchema — used by the Playground UI
  if (clientDataSchema) {
    resourceCatalog.updateTaskMetadata(options.id, {
      schema: clientDataSchema as any,
    });
  }

  // Claim each listed chat.event descriptor: subscribe THIS agent's session to the event's endpoint.
  // The subscriber id is scoped by agent, so the same descriptor on two agents is two subscribers.
  if (events) {
    for (const wh of events) {
      resourceCatalog.markSessionWebhookClaimed(wh.id);
      resourceCatalog.registerWebhookSubscriber({
        endpointId: wh.endpointId,
        target: {
          type: "session",
          id: `${options.id}:${wh.id}`,
          taskIdentifier: options.id,
          keyTemplate: wh.key,
          actionType: wh.type,
          deliverAs: "action",
          ...(wh.filter ? { filter: wh.filter } : {}),
        },
      });
    }
  }

  // Claim each listed channel connector: the same kind of subscriber, but deliverAs "message" so a
  // verified event becomes a turn (the run maps it via the connector's inbound(), resolved by connectorId).
  if (channels) {
    for (const ch of channels) {
      resourceCatalog.markSessionWebhookClaimed(ch.id);
      resourceCatalog.registerWebhookSubscriber({
        endpointId: ch.endpointId,
        target: {
          type: "session",
          id: `${options.id}:${ch.id}`,
          taskIdentifier: options.id,
          keyTemplate: ch.key,
          connectorId: ch.id,
          deliverAs: "message",
          ...(ch.filter ? { filter: ch.filter } : {}),
          ...(ch.startOn ? { startOn: ch.startOn } : {}),
        },
      });
    }
  }

  return task;
}

/**
 * Optional config for {@link chat.withUIMessage}. `streamOptions` become default
 * static `toUIMessageStream()` settings; inner `chat.agent({ uiMessageStreamOptions })`
 * shallow-merges on top (task wins on conflicts).
 */
export type ChatWithUIMessageConfig<TUIM extends UIMessage = UIMessage> = {
  streamOptions?: ChatUIMessageStreamOptions<TUIM>;
};

// ---------------------------------------------------------------------------
// Chat builder
// ---------------------------------------------------------------------------

/**
 * A chainable builder for configuring chat tasks with fixed UI message types,
 * client data schemas, and builder-level hooks that compose with task-level hooks.
 *
 * Obtain a builder via {@link chat.withUIMessage} or {@link chat.withClientData}.
 *
 * @example
 * ```ts
 * export const myChat = chat
 *   .withUIMessage<AgentUiMessage>({ streamOptions: { sendReasoning: true } })
 *   .withClientData({ schema: z.object({ userId: z.string() }) })
 *   .onChatSuspend(async ({ ctx }) => { await disposeResources(ctx.run.id) })
 *   .task({
 *     id: "my-chat",
 *     run: async ({ messages, signal }) => streamText({ model, messages, abortSignal: signal }),
 *   });
 * ```
 */
export interface ChatBuilder<
  TUIMessage extends UIMessage = UIMessage,
  TClientDataSchema extends TaskSchema | undefined = undefined,
> {
  /** Fix the UI message type. Returns a new builder preserving all accumulated state. */
  withUIMessage<TUIM extends UIMessage = UIMessage>(
    config?: ChatWithUIMessageConfig<TUIM>
  ): ChatBuilder<TUIM, TClientDataSchema>;

  /**
   * Fix the client data schema, and how validation failures are handled.
   * Returns a new builder preserving all accumulated state.
   */
  withClientData<TSchema extends TaskSchema>(config: {
    schema: TSchema;
    /**
     * When a frame that arrived mid-turn fails validation, decides when the
     * client-visible error is written.
     *
     * `"turn-end"` (default) waits for the turn to close, so a bad send cannot
     * truncate an answer already being read. `"arrival"` writes it as soon as
     * validation fails, ending the response in progress.
     *
     * `onValidationError` and the task log fire on arrival either way, and the
     * frame is never delivered as a turn.
     */
    reportErrorAt?: "turn-end" | "arrival";
    /** Called when an input fails validation. Composes with the task-level hook. */
    onValidationError?: (event: {
      error: unknown;
      payload: ChatTaskWirePayload<TUIMessage, unknown>;
    }) => Promise<void> | void;
  }): ChatBuilder<TUIMessage, TSchema>;

  /** Register a builder-level `onBoot` hook. Runs before the task-level hook if both are set. */
  onBoot(
    fn: (event: BootEvent<inferSchemaOut<TClientDataSchema>>) => Promise<void> | void
  ): ChatBuilder<TUIMessage, TClientDataSchema>;

  /** Register a builder-level `onPreload` hook. Runs before the task-level hook if both are set. */
  onPreload(
    fn: (event: PreloadEvent<inferSchemaOut<TClientDataSchema>>) => Promise<void> | void
  ): ChatBuilder<TUIMessage, TClientDataSchema>;

  /** Register a builder-level `onChatStart` hook. Runs before the task-level hook if both are set. */
  onChatStart(
    fn: (event: ChatStartEvent<inferSchemaOut<TClientDataSchema>>) => Promise<void> | void
  ): ChatBuilder<TUIMessage, TClientDataSchema>;

  /** Register a builder-level `onTurnStart` hook. Runs before the task-level hook if both are set. */
  onTurnStart(
    fn: (
      event: TurnStartEvent<inferSchemaOut<TClientDataSchema>, TUIMessage>
    ) => Promise<void> | void
  ): ChatBuilder<TUIMessage, TClientDataSchema>;

  /** Register a builder-level `onBeforeTurnComplete` hook. Runs before the task-level hook if both are set. */
  onBeforeTurnComplete(
    fn: (
      event: BeforeTurnCompleteEvent<inferSchemaOut<TClientDataSchema>, TUIMessage>
    ) => Promise<void> | void
  ): ChatBuilder<TUIMessage, TClientDataSchema>;

  /** Register a builder-level `onTurnComplete` hook. Runs before the task-level hook if both are set. */
  onTurnComplete(
    fn: (
      event: TurnCompleteEvent<inferSchemaOut<TClientDataSchema>, TUIMessage>
    ) => Promise<void> | void
  ): ChatBuilder<TUIMessage, TClientDataSchema>;

  /** Register a builder-level `onCompacted` hook. Runs before the task-level hook if both are set. */
  onCompacted(
    fn: (event: CompactedEvent) => Promise<void> | void
  ): ChatBuilder<TUIMessage, TClientDataSchema>;

  /** Register a builder-level `onChatSuspend` hook. Runs before the task-level hook if both are set. */
  onChatSuspend(
    fn: (
      event: ChatSuspendEvent<inferSchemaOut<TClientDataSchema>, TUIMessage>
    ) => Promise<void> | void
  ): ChatBuilder<TUIMessage, TClientDataSchema>;

  /** Register a builder-level `onChatResume` hook. Runs before the task-level hook if both are set. */
  onChatResume(
    fn: (
      event: ChatResumeEvent<inferSchemaOut<TClientDataSchema>, TUIMessage>
    ) => Promise<void> | void
  ): ChatBuilder<TUIMessage, TClientDataSchema>;

  /**
   * Create the chat agent with the accumulated builder configuration.
   *
   * When `withClientData` was called, `clientDataSchema` is injected automatically
   * and omitted from options. Otherwise, it can still be set directly in options
   * (backwards compatible).
   */
  agent: [TClientDataSchema] extends [undefined]
    ? <
        TId extends string,
        TInfer extends TaskSchema | undefined = undefined,
        TAction extends TaskSchema | undefined = undefined,
        TTools extends ToolSet = ToolSet,
      >(
        options: ChatAgentOptions<TId, TInfer, TUIMessage, TAction, TTools>
      ) => Task<TId, ChatTaskWirePayload<TUIMessage, inferSchemaIn<TInfer>>, unknown>
    : <
        TId extends string,
        TAction extends TaskSchema | undefined = undefined,
        TTools extends ToolSet = ToolSet,
      >(
        options: Omit<
          ChatAgentOptions<TId, TClientDataSchema, TUIMessage, TAction, TTools>,
          "clientDataSchema"
        >
      ) => Task<TId, ChatTaskWirePayload<TUIMessage, inferSchemaIn<TClientDataSchema>>, unknown>;

  /**
   * Create a custom agent with manual lifecycle control.
   *
   * The agent appears in the playground but you manage the turn loop,
   * message waiting, and streaming yourself using composable primitives
   * (`chat.messages`, `chat.MessageAccumulator`, `chat.pipeAndCapture`, etc.).
   *
   * Builder hooks (`onPreload`, `onChatStart`, etc.) are not applied —
   * those are managed-lifecycle concepts handled by `.agent()`.
   */
  customAgent: [TClientDataSchema] extends [undefined]
    ? <TId extends string>(
        options: ChatCustomAgentOptions<TId, undefined, TUIMessage>
      ) => Task<TId, ChatTaskWirePayload<TUIMessage, undefined>, unknown>
    : <TId extends string>(
        options: Omit<
          ChatCustomAgentOptions<TId, TClientDataSchema, TUIMessage>,
          "clientDataSchema"
        >
      ) => Task<TId, ChatTaskWirePayload<TUIMessage, inferSchemaIn<TClientDataSchema>>, unknown>;
}

/** @internal */
type ChatBuilderHooks = {
  onBoot?: (event: any) => Promise<void> | void;
  onPreload?: (event: any) => Promise<void> | void;
  onChatStart?: (event: any) => Promise<void> | void;
  onTurnStart?: (event: any) => Promise<void> | void;
  onBeforeTurnComplete?: (event: any) => Promise<void> | void;
  onTurnComplete?: (event: any) => Promise<void> | void;
  onCompacted?: (event: any) => Promise<void> | void;
  onChatSuspend?: (event: any) => Promise<void> | void;
  onChatResume?: (event: any) => Promise<void> | void;
};

/** @internal */
type ChatBuilderConfig = {
  uiStreamOptions?: ChatUIMessageStreamOptions<any>;
  clientDataSchema?: TaskSchema;
  clientDataReportErrorAt?: "turn-end" | "arrival";
  clientDataOnValidationError?: ChatCustomAgentClientDataErrorHandler;
  hooks: ChatBuilderHooks;
};

function composeHooks<T>(
  builderHook: ((event: T) => Promise<void> | void) | undefined,
  taskHook: ((event: T) => Promise<void> | void) | undefined
): ((event: T) => Promise<void>) | undefined {
  if (!builderHook) return taskHook as any;
  if (!taskHook) return builderHook as any;
  return async (event: T) => {
    await builderHook(event);
    await taskHook(event);
  };
}

function createChatBuilder<
  TUIMessage extends UIMessage = UIMessage,
  TClientDataSchema extends TaskSchema | undefined = undefined,
>(config: ChatBuilderConfig): ChatBuilder<TUIMessage, TClientDataSchema> {
  return {
    withUIMessage<TUIM extends UIMessage = UIMessage>(uimConfig?: ChatWithUIMessageConfig<TUIM>) {
      return createChatBuilder<TUIM, TClientDataSchema>({
        ...config,
        uiStreamOptions: uimConfig?.streamOptions ?? config.uiStreamOptions,
      });
    },

    withClientData<TSchema extends TaskSchema>(cdConfig: {
      schema: TSchema;
      reportErrorAt?: "turn-end" | "arrival";
      onValidationError?: ChatCustomAgentClientDataErrorHandler;
    }) {
      return createChatBuilder<TUIMessage, TSchema>({
        ...config,
        clientDataSchema: cdConfig.schema,
        clientDataReportErrorAt: cdConfig.reportErrorAt ?? config.clientDataReportErrorAt,
        clientDataOnValidationError:
          cdConfig.onValidationError ?? config.clientDataOnValidationError,
      });
    },

    onBoot(fn: (event: BootEvent<inferSchemaOut<TClientDataSchema>>) => Promise<void> | void) {
      return createChatBuilder<TUIMessage, TClientDataSchema>({
        ...config,
        hooks: { ...config.hooks, onBoot: fn },
      });
    },
    onPreload(
      fn: (event: PreloadEvent<inferSchemaOut<TClientDataSchema>>) => Promise<void> | void
    ) {
      return createChatBuilder<TUIMessage, TClientDataSchema>({
        ...config,
        hooks: { ...config.hooks, onPreload: fn },
      });
    },
    onChatStart(
      fn: (event: ChatStartEvent<inferSchemaOut<TClientDataSchema>>) => Promise<void> | void
    ) {
      return createChatBuilder<TUIMessage, TClientDataSchema>({
        ...config,
        hooks: { ...config.hooks, onChatStart: fn },
      });
    },
    onTurnStart(
      fn: (
        event: TurnStartEvent<inferSchemaOut<TClientDataSchema>, TUIMessage>
      ) => Promise<void> | void
    ) {
      return createChatBuilder<TUIMessage, TClientDataSchema>({
        ...config,
        hooks: { ...config.hooks, onTurnStart: fn },
      });
    },
    onBeforeTurnComplete(
      fn: (
        event: BeforeTurnCompleteEvent<inferSchemaOut<TClientDataSchema>, TUIMessage>
      ) => Promise<void> | void
    ) {
      return createChatBuilder<TUIMessage, TClientDataSchema>({
        ...config,
        hooks: { ...config.hooks, onBeforeTurnComplete: fn },
      });
    },
    onTurnComplete(
      fn: (
        event: TurnCompleteEvent<inferSchemaOut<TClientDataSchema>, TUIMessage>
      ) => Promise<void> | void
    ) {
      return createChatBuilder<TUIMessage, TClientDataSchema>({
        ...config,
        hooks: { ...config.hooks, onTurnComplete: fn },
      });
    },
    onCompacted(fn: (event: CompactedEvent) => Promise<void> | void) {
      return createChatBuilder<TUIMessage, TClientDataSchema>({
        ...config,
        hooks: { ...config.hooks, onCompacted: fn },
      });
    },
    onChatSuspend(
      fn: (
        event: ChatSuspendEvent<inferSchemaOut<TClientDataSchema>, TUIMessage>
      ) => Promise<void> | void
    ) {
      return createChatBuilder<TUIMessage, TClientDataSchema>({
        ...config,
        hooks: { ...config.hooks, onChatSuspend: fn },
      });
    },
    onChatResume(
      fn: (
        event: ChatResumeEvent<inferSchemaOut<TClientDataSchema>, TUIMessage>
      ) => Promise<void> | void
    ) {
      return createChatBuilder<TUIMessage, TClientDataSchema>({
        ...config,
        hooks: { ...config.hooks, onChatResume: fn },
      });
    },

    agent(options: any) {
      const mergedUiStream =
        config.uiStreamOptions && options.uiMessageStreamOptions
          ? { ...config.uiStreamOptions, ...options.uiMessageStreamOptions }
          : (options.uiMessageStreamOptions ?? config.uiStreamOptions);

      return chatAgent({
        ...options,
        ...(config.clientDataSchema ? { clientDataSchema: config.clientDataSchema } : {}),
        uiMessageStreamOptions: mergedUiStream,
        onBoot: composeHooks(config.hooks.onBoot, options.onBoot),
        onRecoveryBoot: options.onRecoveryBoot,
        onPreload: composeHooks(config.hooks.onPreload, options.onPreload),
        onChatStart: composeHooks(config.hooks.onChatStart, options.onChatStart),
        onTurnStart: composeHooks(config.hooks.onTurnStart, options.onTurnStart),
        onBeforeTurnComplete: composeHooks(
          config.hooks.onBeforeTurnComplete,
          options.onBeforeTurnComplete
        ),
        onTurnComplete: composeHooks(config.hooks.onTurnComplete, options.onTurnComplete),
        onCompacted: composeHooks(config.hooks.onCompacted, options.onCompacted),
        onChatSuspend: composeHooks(config.hooks.onChatSuspend, options.onChatSuspend),
        onChatResume: composeHooks(config.hooks.onChatResume, options.onChatResume),
      });
    },

    customAgent(options: any) {
      return chatCustomAgent({
        ...options,
        ...(config.clientDataSchema ? { clientDataSchema: config.clientDataSchema } : {}),
        ...(config.clientDataReportErrorAt
          ? { clientDataReportErrorAt: config.clientDataReportErrorAt }
          : {}),
        onClientDataValidationError: composeHooks(
          config.clientDataOnValidationError,
          options.onClientDataValidationError
        ),
      });
    },
  } as unknown as ChatBuilder<TUIMessage, TClientDataSchema>;
}

/**
 * Fix the UI message type for a chat task (AI SDK `UIMessage` generics) while
 * keeping `id` and `clientDataSchema` inference on the inner {@link chat.agent} call.
 *
 * Returns a {@link ChatBuilder} that supports chaining `.withClientData()`,
 * hook methods (`.onPreload()`, `.onChatSuspend()`, etc.), and `.task()`.
 *
 * @example
 * ```ts
 * type AgentUiMessage = UIMessage<unknown, UIDataTypes, UITools>;
 *
 * export const myChat = chat.withUIMessage<AgentUiMessage>({
 *   streamOptions: { sendReasoning: true },
 * }).task({
 *   id: "my-chat",
 *   run: async ({ messages, signal }) => { ... },
 * });
 * ```
 */
function withUIMessage<TUIM extends UIMessage = UIMessage>(
  config?: ChatWithUIMessageConfig<TUIM>
): ChatBuilder<TUIM, undefined> {
  return createChatBuilder<TUIM, undefined>({
    uiStreamOptions: config?.streamOptions,
    hooks: {},
  });
}

/**
 * Fix the client data schema for a chat task, providing typed `clientData`
 * in all hooks and the `run` function.
 *
 * Returns a {@link ChatBuilder} that supports chaining `.withUIMessage()`,
 * hook methods (`.onPreload()`, `.onChatSuspend()`, etc.), and `.task()`.
 *
 * @example
 * ```ts
 * export const myChat = chat
 *   .withClientData({ schema: z.object({ userId: z.string() }) })
 *   .task({
 *     id: "my-chat",
 *     onPreload: async ({ clientData }) => {
 *       // clientData is typed as { userId: string }
 *     },
 *     run: async ({ messages, signal }) => { ... },
 *   });
 * ```
 */
function withClientData<TSchema extends TaskSchema>(config: {
  schema: TSchema;
  reportErrorAt?: "turn-end" | "arrival";
  onValidationError?: ChatCustomAgentClientDataErrorHandler;
}): ChatBuilder<UIMessage, TSchema> {
  return createChatBuilder<UIMessage, TSchema>({
    clientDataSchema: config.schema,
    clientDataReportErrorAt: config.reportErrorAt,
    clientDataOnValidationError: config.onValidationError,
    hooks: {},
  });
}

/**
 * Namespace for AI SDK chat integration.
 *
 * @example
 * ```ts
 * import { chat } from "@trigger.dev/sdk/ai";
 *
 * // Define a chat task
 * export const myChat = chat.agent({
 *   id: "my-chat",
 *   run: async ({ messages, signal }) => {
 *     return streamText({ model, messages, abortSignal: signal });
 *   },
 * });
 *
 * // Pipe a stream manually (from inside a task)
 * await chat.pipe(streamTextResult);
 *
 * // Create an access token (from a server action)
 * const token = await chat.createAccessToken("my-chat");
 * ```
 */
// ---------------------------------------------------------------------------
// Runtime configuration helpers
// ---------------------------------------------------------------------------

const TURN_TIMEOUT_METADATA_KEY = "chat.turnTimeout";
const IDLE_TIMEOUT_METADATA_KEY = "chat.idleTimeout";

/**
 * Override the turn timeout for subsequent turns in the current run.
 *
 * The turn timeout controls how long the run stays suspended (freeing compute)
 * waiting for the next user message. When it expires, the run completes
 * gracefully and the next message starts a fresh run.
 *
 * Call from inside a `chatAgent` run function to adjust based on context.
 *
 * @param duration - A duration string (e.g. `"5m"`, `"1h"`, `"30s"`)
 *
 * @example
 * ```ts
 * run: async ({ messages, signal }) => {
 *   chat.setTurnTimeout("2h");
 *   return streamText({ model, messages, abortSignal: signal });
 * }
 * ```
 */
function setTurnTimeout(duration: string): void {
  metadata.set(TURN_TIMEOUT_METADATA_KEY, duration);
}

/**
 * Override the turn timeout in seconds for subsequent turns in the current run.
 *
 * @param seconds - Number of seconds to wait for the next message before ending the run
 *
 * @example
 * ```ts
 * run: async ({ messages, signal }) => {
 *   chat.setTurnTimeoutInSeconds(3600); // 1 hour
 *   return streamText({ model, messages, abortSignal: signal });
 * }
 * ```
 */
function setTurnTimeoutInSeconds(seconds: number): void {
  metadata.set(TURN_TIMEOUT_METADATA_KEY, `${seconds}s`);
}

/**
 * Override the idle timeout for subsequent turns in the current run.
 *
 * The idle timeout controls how long the run stays active (using compute)
 * after each turn, waiting for the next message. During this window,
 * responses are instant. After it expires, the run suspends.
 *
 * @param seconds - Number of seconds to stay idle (0 to suspend immediately)
 *
 * @example
 * ```ts
 * run: async ({ messages, signal }) => {
 *   chat.setIdleTimeoutInSeconds(60);
 *   return streamText({ model, messages, abortSignal: signal });
 * }
 * ```
 */
function setIdleTimeoutInSeconds(seconds: number): void {
  metadata.set(IDLE_TIMEOUT_METADATA_KEY, seconds);
}

/**
 * Override the `toUIMessageStream()` options for the current turn.
 *
 * These options control how the `StreamTextResult` is converted to a
 * `UIMessageChunk` stream — error handling, reasoning/source visibility,
 * message metadata, etc.
 *
 * Per-turn options are merged on top of the static `uiMessageStreamOptions`
 * set on `chat.agent()`. Per-turn values win on conflicts.
 *
 * @example
 * ```ts
 * run: async ({ messages, signal }) => {
 *   chat.setUIMessageStreamOptions({
 *     sendReasoning: true,
 *     onError: (error) => error instanceof Error ? error.message : "An error occurred.",
 *   });
 *   return streamText({ model, messages, abortSignal: signal });
 * }
 * ```
 */
function setUIMessageStreamOptions(options: ChatUIMessageStreamOptions<UIMessage>): void {
  locals.set(chatUIStreamPerTurnKey, options);
}

/**
 * Resolve the effective UIMessageStream options by merging:
 * 1. Static task-level options (from `chat.agent({ uiMessageStreamOptions })`)
 * 2. Per-turn overrides (from `chat.setUIMessageStreamOptions()`)
 *
 * Per-turn values win on conflicts. Clears the per-turn override after reading
 * so it doesn't leak into subsequent turns.
 * @internal
 */
function resolveUIMessageStreamOptions(): ChatUIMessageStreamOptions<UIMessage> {
  const staticOptions = locals.get(chatUIStreamStaticKey) ?? {};
  const perTurnOptions = locals.get(chatUIStreamPerTurnKey) ?? {};
  // Clear per-turn override so it doesn't leak into subsequent turns
  locals.set(chatUIStreamPerTurnKey, undefined);
  return { ...staticOptions, ...perTurnOptions };
}

// ---------------------------------------------------------------------------
// Stop detection
// ---------------------------------------------------------------------------

/**
 * The channel surface of the current turn, from anywhere inside a `chat.agent` run, including a
 * tool's `execute`. Undefined on a browser turn or when the connector defines no reactions and no
 * `surface()`. Pass the connector's surface type to get its helpers typed:
 *
 * @example
 * ```ts
 * execute: async ({ steps }) => {
 *   const linear = chat.surface<LinearRunSurface>();
 *   if (linear) await linear.plan(steps);
 * }
 * ```
 */
function getChannelSurface<T extends ChannelRunSurface = ChannelRunSurface>(): T | undefined {
  return locals.get(chatChannelSurfaceKey) as T | undefined;
}

/**
 * Check whether the user stopped generation during the current turn.
 *
 * Works from **anywhere** inside a `chat.agent` run — including inside
 * `streamText`'s `onFinish` callback — without needing to thread the
 * `stopSignal` through closures.
 *
 * This is especially useful when the AI SDK's `isAborted` flag is unreliable
 * (e.g. when using `createUIMessageStream` + `writer.merge()`).
 *
 * @example
 * ```ts
 * onFinish: ({ isAborted }) => {
 *   const wasStopped = isAborted || chat.isStopped();
 *   if (wasStopped) {
 *     // handle stop
 *   }
 * }
 * ```
 */
function isStopped(): boolean {
  const controller = locals.get(chatStopControllerKey);
  return controller?.signal.aborted ?? false;
}

// ---------------------------------------------------------------------------
// Version upgrade
// ---------------------------------------------------------------------------

/**
 * Hand the conversation over to another deployment.
 *
 * The handover happens immediately and server-side: a successor run is created
 * and picks the conversation up from `session.in`. The transport keeps reading
 * the same session output, so no client action is needed and nothing waits for
 * the next message.
 *
 * Without a target the session's pin is cleared, so the successor lands on the
 * latest deployed version; with `externalDeploymentId` the session is re-pinned
 * to that deployment.
 *
 * When called from `onTurnStart` or `onValidateMessages`, `run()` is skipped
 * entirely and the successor answers the message that opened the turn.
 *
 * When called from `run()`, a tool or `chat.defer()` while the turn is
 * streaming, the turn stops at its next step boundary and the successor
 * continues the same reply from there (nothing is lost or run twice). A turn
 * with no further step completes normally and the handover happens afterward.
 *
 * Call from `onTurnStart`, `onValidateMessages`, `onChatResume`, `run()`,
 * or inside `chat.defer()`.
 *
 * @example
 * ```ts
 * const SUPPORTED_VERSIONS = new Set(["v2", "v3"]);
 *
 * chat.agent({
 *   id: "my-chat",
 *   onTurnStart: async ({ clientData }) => {
 *     if (clientData?.protocolVersion && !SUPPORTED_VERSIONS.has(clientData.protocolVersion)) {
 *       chat.requestUpgrade();
 *     }
 *   },
 *   run: async ({ messages }) => { ... },
 * });
 * ```
 */
function requestUpgrade(options?: { externalDeploymentId?: string }): void {
  locals.set(chatUpgradeRequestedKey, true);

  // Without a target the handoff clears the session's pin; with one it re-pins to that deployment.
  const target = options?.externalDeploymentId?.trim();
  if (target) locals.set(chatUpgradeExternalDeploymentIdKey, target);
}

/** @internal Requests a handoff when the session's pin no longer names this deployment. */
async function followSessionPin(
  chatId: string | undefined,
  policy: ChatVersionSkewPolicy | undefined
): Promise<void> {
  if (!chatId) {
    return;
  }

  const deployedExternalId = locals.get(chatAgentRunContextKey)?.deployment?.externalId;

  if (policy !== "hold" && !deployedExternalId) {
    logger.debug("chat.versionSkew: cannot follow the session pin", {
      chatId,
      reason: "the run context carries no deployment.externalId",
    });
  }

  const target = await resolvePinToFollow({
    policy,
    deployedExternalId,
    upgradeAlreadyRequested: locals.get(chatUpgradeRequestedKey) === true,
    readPin: async () =>
      (await sessions.retrieve(chatId, { retry: { maxAttempts: 2, randomize: true } }))
        .triggerConfig,
  });

  if (!target) {
    return;
  }

  logger.info("chat.versionSkew: following the session pin", { chatId, target });
  requestUpgrade({ externalDeploymentId: target });
}

/**
 * Hand off the current custom agent Session to a fresh run.
 *
 * This is the low-level handoff for a fully hand-rolled
 * `chat.customAgent()` loop. This method rejects while a
 * `chat.createSession()` iterator is active. Close the iterator before calling
 * it. If `return()` races an active `next()`, it waits for that read to settle
 * before releasing the handoff guard. Call only between turns and after
 * detaching input listeners for the old run. If the old run completed its
 * current turn, persist its state and call {@link chatWriteTurnComplete} before
 * handing off.
 * Do not write a new turn boundary after input that the continuation run should
 * process has been dispatched: the boundary acknowledges that input.
 *
 * The server starts the continuation run but does not stop this run, so return
 * from the task immediately after awaiting this function. The promise rejects
 * if the server cannot complete the handoff.
 *
 * Pending Session input that the old run has not consumed remains on the
 * durable `.in` stream and is delivered to the continuation run.
 *
 * @example
 * ```ts
 * // Detach any chat.messages.on() subscriptions you created.
 * await persistMessages();
 * await chat.writeTurnComplete();
 * await chat.endAndContinue();
 * return;
 * ```
 */
async function endAndContinue(): Promise<void> {
  if (locals.get(chatCustomAgentRunKey) !== true) {
    throw new Error(
      "chat.endAndContinue() can only be called from inside a chat.customAgent() run"
    );
  }
  if ((locals.get(chatActiveSessionIteratorsKey) ?? 0) > 0) {
    throw new Error(
      "chat.endAndContinue() cannot be called while a chat.createSession() iterator is active. Close the iterator, then call chat.endAndContinue()."
    );
  }

  await performEndAndContinue({ reason: "continuation" });
}

/** @internal Shared server handoff used by managed and custom agent loops. */
/** Returns the id of the run that took over the session, when the server answered. */
async function performEndAndContinue(options: {
  reason: "continuation" | "upgrade" | "skew-threshold";
  externalDeploymentId?: string;
  handover?: SessionRunHandover;
}): Promise<string | undefined> {
  const chatId = locals.get(chatExternalIdKey);
  const callingRunId = locals.get(chatAgentRunContextKey)?.run.id;

  if (!chatId || !callingRunId) {
    throw new Error("Cannot end and continue without an active chat agent run");
  }

  const externalDeploymentId = options.externalDeploymentId;
  const apiClient = apiClientManager.clientOrThrow();
  const result = await apiClient.endAndContinueSession(chatId, {
    callingRunId,
    reason: options.reason,
    ...(externalDeploymentId ? { externalDeploymentId } : {}),
    ...(options.handover ? { handover: options.handover } : {}),
  });

  if (result?.pendingVersion !== true) {
    return result?.runId;
  }

  // The successor parked. Say so on `.out` while this run still can — the transport's
  // subscription survives the swap, so the client learns without waiting for its next send.
  const [error] = await tryCatch(
    getChatSession().out.writeControl(TRIGGER_CONTROL_SUBTYPE.PENDING_VERSION)
  );

  if (error) {
    logger.warn("could not signal a parked handoff", { chatId, error });
  }
  return result.runId;
}

/**
 * Exit the run after the current turn completes, without waiting for the
 * next message. Unlike {@link requestUpgrade}, no upgrade-required signal
 * is sent to the client — the turn finishes normally, `onTurnComplete`
 * fires, and the loop exits instead of going idle.
 *
 * Call from `run()`, `chat.defer()`, `onBeforeTurnComplete`, or
 * `onTurnComplete` to end the run on your own terms (budget exhausted,
 * task complete, goal achieved, etc.).
 *
 * The next user message on the same `chatId` starts a fresh run via the
 * normal continuation mechanism.
 *
 * @example
 * ```ts
 * chat.agent({
 *   id: "one-shot-agent",
 *   run: async ({ messages, signal }) => {
 *     const result = streamText({ model: openai("gpt-4o"), messages, abortSignal: signal });
 *     // Single-response agent — exit after this turn.
 *     chat.endRun();
 *     return result;
 *   },
 * });
 * ```
 */
function endRun(): void {
  locals.set(chatEndRunRequestedKey, true);
}

/**
 * End the whole conversation, permanently. The session row is closed, further
 * appends are refused, and the run exits without scheduling a continuation.
 *
 * This is the session-level stop. {@link endRun} ends the current run and lets
 * the next message start a fresh one; `chat.close()` ends the session itself,
 * so there is no next message. Use it for a budget cap, a completed goal,
 * abuse detection, or a user signing out.
 *
 * In a `chat.agent`, call it from `run()`, `prepareStep`, or
 * `onBeforeTurnComplete`. Called mid-step, it aborts the in-flight
 * `streamText` the same way the stop signal does, so the partial response is
 * still captured and streamed. The turn then completes normally, a terminal
 * `session-closed` record carrying `reason` is written to the response stream,
 * and the loop exits.
 *
 * Prefer `onBeforeTurnComplete` over `onTurnComplete`. It carries the same
 * fields but still runs while the stream is open, so the closed state rides
 * out on the turn's final record. `onTurnComplete` runs after that record, so
 * a close decided there does not reach a reader that has already finished the
 * turn, and the user only finds out when their next message is refused.
 *
 * In a `chat.customAgent`, call it anywhere in your own loop. The close is
 * performed when `run()` returns, so it lands whether you break out of a
 * `chat.createSession` loop, return early, or hand-roll the loop entirely.
 *
 * Closing is one-way: a closed session cannot be reopened. Its transcript
 * stays readable.
 *
 * @example
 * ```ts
 * chat.agent({
 *   id: "budgeted-agent",
 *   onBeforeTurnComplete: async ({ usage }) => {
 *     if (await overBudget(usage)) {
 *       chat.close({ reason: "Monthly budget reached" });
 *     }
 *   },
 * });
 * ```
 */
function close(options?: { reason?: string }): void {
  if (!locals.get(chatExternalIdKey)) {
    throw new Error(
      "chat.close() can only be called from inside a chat.agent() or chat.customAgent() run"
    );
  }
  if (locals.get(chatSandboxedRunKey)) {
    throw new Error(
      "chat.close() is not available in a sandboxed agent. Call chat.endRun() to exit this run, " +
        "and close the session from your backend."
    );
  }

  // Bound the reason once, here. It goes out on S2 record headers as well as
  // the close API, and an oversized value would fail the turn-complete write
  // that carries the turn boundary, costing the client far more than the
  // reason text.
  // Trailing high surrogate: the cut landed between the two halves of an
  // astral character, and encoding the orphan to UTF-8 for a record header
  // yields a replacement character. Drop it rather than ship mojibake.
  const reason = options?.reason
    ?.slice(0, CHAT_CLOSE_REASON_MAX_LENGTH)
    .replace(/[\uD800-\uDBFF]$/, "");
  locals.set(chatCloseRequestedKey, reason ? { reason } : {});

  // Mid-step call: unblock the in-flight streamText exactly like the stop
  // signal, so the turn can reach its turn boundary instead of running the
  // model out to completion after the decision to close has been made.
  locals.get(chatStopControllerKey)?.abort(reason ?? "closed");
}

/**
 * @internal Terminal close sequence, run once at whichever exit site observes
 * the close request. Writes the standalone `session-closed` record, then closes
 * the session row.
 *
 * The record lands after the turn's `turn-complete`, so a client reading that
 * turn's stream has already terminated on it and will not see this one. It is
 * there for a reconnect and for replay. What a live client reads is the
 * `session-closed` header stamped onto `turn-complete` itself by
 * `writeTurnCompleteChunk`, which fires whenever the close was decided before
 * the turn ended. A close decided from `onTurnComplete` is past that point, so
 * the client learns from the 409 on its next send.
 */
async function performChatClose(): Promise<void> {
  const request = locals.get(chatCloseRequestedKey);
  if (!request || locals.get(chatClosePerformedKey)) return;

  const reason = request.reason;

  // Two flags, not one. The record is a client-visible event and must not be
  // written twice, but the row close is the part that actually ends the
  // conversation: flagging it as done before it succeeds would let a transient
  // failure leave the session open with no later call willing to retry.
  if (!locals.get(chatCloseRecordWrittenKey)) {
    locals.set(chatCloseRecordWrittenKey, true);
    try {
      const session = getChatSession();
      await session.out.writeControl(
        TRIGGER_CONTROL_SUBTYPE.SESSION_CLOSED,
        reason ? [[SESSION_CLOSED_REASON_HEADER, reason]] : undefined
      );
    } catch (error) {
      logger.warn("chat.close: failed to write the session-closed record", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const chatId = locals.get(chatExternalIdKey);
  if (!chatId) return;

  try {
    await sessions.close(chatId, {
      ...(reason ? { reason } : {}),
      ...(locals.get(chatAgentRunContextKey)?.run.id
        ? { callingRunId: locals.get(chatAgentRunContextKey)!.run.id }
        : {}),
    });
    locals.set(chatClosePerformedKey, true);
  } catch (error) {
    // Deliberately NOT flagged as performed: the close API is idempotent, so a
    // later exit site on this run gets to retry it. Losing every retry to a
    // transient failure would leave the row open and the conversation alive.
    // Non-fatal either way — the run still exits.
    logger.error("chat.close: failed to close the session", {
      chatId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

// ---------------------------------------------------------------------------
// Per-turn deferred work
// ---------------------------------------------------------------------------

/**
 * Register a promise that runs in the background during the current turn.
 *
 * Use this to move non-blocking work (DB writes, analytics, etc.) out of
 * the critical path. The promise runs in parallel with streaming and is
 * awaited (with a 5 s timeout) before `onTurnComplete` fires.
 *
 * @example
 * ```ts
 * onTurnStart: async ({ chatId, uiMessages }) => {
 *   // Pass a promise directly
 *   chat.defer(db.chat.update({ where: { id: chatId }, data: { messages: uiMessages } }));
 *
 *   // Or pass an async function — cleaner for multi-step work
 *   chat.defer(async () => {
 *     const flags = await getFeatureFlags();
 *     if (flags.forceUpgrade) chat.requestUpgrade();
 *   });
 * },
 * ```
 */
function chatDefer(promiseOrFn: Promise<unknown> | (() => Promise<unknown>)): void {
  const promises = locals.get(chatDeferKey);
  if (promises) {
    promises.add(typeof promiseOrFn === "function" ? promiseOrFn() : promiseOrFn);
  }
}

// ---------------------------------------------------------------------------
// Background context injection
// ---------------------------------------------------------------------------

/**
 * Queue model messages for injection at the next `prepareStep` boundary.
 *
 * Use this to inject context from background work into the agent's conversation.
 * Messages are appended to the model messages before the next LLM inference call.
 *
 * Combine with `chat.defer()` to run background analysis and inject results:
 *
 * @example
 * ```ts
 * onTurnComplete: async ({ messages }) => {
 *   chat.defer((async () => {
 *     const review = await generateObject({
 *       model: openai("gpt-4o-mini"),
 *       messages: [...messages, { role: "user", content: "Review the last response." }],
 *       schema: z.object({ suggestions: z.array(z.string()) }),
 *     });
 *     if (review.object.suggestions.length > 0) {
 *       chat.inject([{
 *         role: "system",
 *         content: `Improvements for next response:\n${review.object.suggestions.join("\n")}`,
 *       }]);
 *     }
 *   })());
 * },
 * ```
 */
function injectBackgroundContext(messages: ModelMessage[]): void {
  const systemBlocks = messages.filter(
    (message): message is SystemModelMessage => message.role === "system"
  );
  const conversational = messages.filter((message) => message.role !== "system");

  if (systemBlocks.length > 0) {
    const instructions = locals.get(chatInjectedInstructionsKey) ?? [];
    instructions.push(...systemBlocks);
    locals.set(chatInjectedInstructionsKey, instructions);
  }

  if (conversational.length > 0) {
    const queue = locals.get(chatBackgroundQueueKey) ?? [];
    queue.push(...conversational);
    locals.set(chatBackgroundQueueKey, queue);
  }
}

// ---------------------------------------------------------------------------
// Aborted message cleanup
// ---------------------------------------------------------------------------

/**
 * Clean up a UIMessage that was captured during an aborted/stopped turn.
 *
 * When generation is stopped mid-stream, the captured message may contain:
 * - Tool parts stuck in incomplete states (`partial-call`, `input-available`,
 *   `input-streaming`) that cause permanent UI spinners
 * - Reasoning parts with `state: "streaming"` instead of `"done"`
 * - Text parts with `state: "streaming"` instead of `"done"`
 *
 * This function returns a cleaned copy with:
 * - Incomplete tool parts removed entirely
 * - Reasoning and text parts marked as `"done"`
 *
 * `chat.agent` calls this automatically when stop is detected before passing
 * the response to `onTurnComplete`. Use this manually when calling `pipeChat`
 * directly and capturing response messages yourself.
 *
 * @example
 * ```ts
 * onTurnComplete: async ({ responseMessage, stopped }) => {
 *   // Already cleaned automatically by chat.agent — but if you captured
 *   // your own message via pipeChat, clean it manually:
 *   const cleaned = chat.cleanupAbortedParts(myMessage);
 *   await db.messages.save(cleaned);
 * }
 * ```
 */
function cleanupAbortedParts<TUIM extends UIMessage>(message: TUIM): TUIM {
  if (!message.parts) return message;

  const isToolPart = (part: any) =>
    part.type === "tool-invocation" ||
    part.type?.startsWith("tool-") ||
    part.type === "dynamic-tool";

  return {
    ...message,
    parts: message.parts
      .filter((part: any) => {
        if (!isToolPart(part)) return true;
        // Remove tool parts that never completed execution.
        // partial-call: input was still streaming when aborted.
        // input-available: input was complete but tool never ran.
        // input-streaming: input was mid-stream.
        const state = part.toolInvocation?.state ?? part.state;
        return (
          state !== "partial-call" && state !== "input-available" && state !== "input-streaming"
        );
      })
      .map((part: any) => {
        // Mark streaming reasoning as done
        if (part.type === "reasoning" && part.state === "streaming") {
          return { ...part, state: "done" };
        }
        // Mark streaming text as done
        if (part.type === "text" && part.state === "streaming") {
          return { ...part, state: "done" };
        }
        return part;
      }),
  } as TUIM;
}

// ---------------------------------------------------------------------------
// Composable primitives for raw task chat
// ---------------------------------------------------------------------------

/**
 * Create a managed stop signal wired to the chat stop input stream.
 *
 * Call once at the start of your run. Use `signal` as the abort signal for
 * `streamText`. Call `reset()` at the start of each turn to get a fresh
 * per-turn signal. Call `cleanup()` when the run ends.
 *
 * @example
 * ```ts
 * const stop = chat.createStopSignal();
 * for (let turn = 0; turn < 100; turn++) {
 *   stop.reset();
 *   const result = streamText({ model, messages, abortSignal: stop.signal });
 *   await chat.pipe(result);
 *   // ...
 * }
 * stop.cleanup();
 * ```
 */
function createStopSignal(): {
  readonly signal: AbortSignal;
  reset: () => void;
  cleanup: () => void;
} {
  let controller = new AbortController();
  const sub = stopInput.on((data) => {
    controller.abort(data?.message || "stopped");
  });
  return {
    get signal() {
      return controller.signal;
    },
    reset() {
      controller = new AbortController();
    },
    cleanup() {
      sub.off();
    },
  };
}

/**
 * Signal the frontend that the current turn is complete.
 *
 * The `TriggerChatTransport` intercepts this to close the ReadableStream
 * for the current turn. Call after piping the response stream.
 *
 * Returns two resume cursors for the turn boundary, both saveable from the
 * task instead of round-tripping them back from the client:
 * - `lastEventId` — the turn-complete control record's seq_num on
 *   `session.out`; where the next turn's output stream resumes.
 * - `sessionInEventId` — the safe-to-resume-from cursor on `session.in` as of
 *   this turn-complete. It is the highest sequence that can be resumed past
 *   without skipping an unhandled message, so it is held back behind any
 *   message still buffered unconsumed and is NOT necessarily the sequence of
 *   the record this turn answered. Trigger owns input-cursor recovery, so this
 *   is for correlation / out-of-sync detection, not required. Treat it as a
 *   lower bound: a value below the record you just handled is expected, not a
 *   sign of a lost turn.
 *
 * Either is `undefined` when the corresponding cursor isn't available.
 *
 * @example
 * ```ts
 * await chat.pipe(result);
 * const { lastEventId, sessionInEventId } = await chat.writeTurnComplete();
 * await db.chats.update(chatId, { lastEventId, sessionInEventId });
 * ```
 */
async function chatWriteTurnComplete(options?: {
  /**
   * @deprecated Ignored. Turn-complete records carry no token; the transport
   * renews its token through its `accessToken` callback.
   */
  publicAccessToken?: string;
}): Promise<{ lastEventId?: string; sessionInEventId?: string }> {
  await flushDeferredChatCustomAgentClientDataErrors();
  if (options?.publicAccessToken !== undefined && !warnedWriteTurnCompleteToken) {
    warnedWriteTurnCompleteToken = true;
    logger.warn(
      "chat.writeTurnComplete: the `publicAccessToken` option is deprecated and ignored. " +
        "Turn-complete records carry no token; clients renew theirs through `accessToken`."
    );
  }
  const result = await writeTurnCompleteChunk();
  // Same cursor written to the `session-in-event-id` header inside
  // `writeTurnCompleteChunk`; surfaced here so the caller can persist it.
  const inCursor = chatInputRouter().resumeFloor();
  return {
    lastEventId: result?.lastEventId,
    ...(inCursor !== undefined ? { sessionInEventId: String(inCursor) } : {}),
  };
}

let warnedWriteTurnCompleteToken = false;

/**
 * Writes the client-data errors held back by the default `"turn-end"` timing.
 *
 * Ordered before the turn-complete chunk, matching the error-then-turn-complete
 * shape the submitted-turn and async-read paths already write.
 */
async function flushDeferredChatCustomAgentClientDataErrors(): Promise<void> {
  const deferred = locals.get(chatCustomAgentDeferredClientDataErrorsKey);
  if (!deferred || deferred.length === 0) return;
  locals.set(chatCustomAgentDeferredClientDataErrorsKey, []);
  for (const payload of deferred) {
    try {
      await writeChatCustomAgentClientDataErrorToStream(payload);
    } catch {
      /* non-fatal */
    }
  }
}

/**
 * The outcome of a turn's stream, reported by {@link pipeChatAndCapture}.
 *
 * - `complete` — the stream finished on its own.
 * - `aborted` — the stream was stopped via the `signal` (user stop / cancel).
 * - `error` — the stream threw; `error` carries what was thrown.
 *
 * `message` holds whatever the assistant produced and is present for every
 * status — including `aborted` and `error` — as long as any output streamed
 * before the stop or failure, so partial responses are never lost.
 */
export type PipeAndCaptureResult = {
  /** The captured assistant message, or `undefined` if nothing streamed. */
  message: UIMessage | undefined;
  /** Coarse outcome of the stream. */
  status: "complete" | "aborted" | "error";
  /** The AI SDK finish reason, when the stream reported one. */
  finishReason?: FinishReason;
  /** What the stream threw, present only when `status === "error"`. */
  error?: unknown;
};

/** Whether a buffered chunk is a stream-level `error` chunk. */
function isErrorUIMessageChunk(chunk: UIMessageChunk): boolean {
  return (chunk as { type?: string }).type === "error";
}

/**
 * Pass every chunk through untouched while recording it in `buffer`. Handles
 * both the `AsyncIterable` and `ReadableStream` shapes `toUIMessageStream()`
 * can return, and propagates a source error to the consumer after buffering
 * whatever streamed first. See {@link pipeChatAndCapture} for why.
 */
function tapUIMessageChunks(
  source: AsyncIterable<unknown> | ReadableStream<unknown>,
  buffer: UIMessageChunk[]
): ReadableStream<unknown> | AsyncGenerator<unknown> {
  if (isReadableStream(source)) {
    return source.pipeThrough(
      new TransformStream<unknown, unknown>({
        transform(chunk, controller) {
          buffer.push(chunk as UIMessageChunk);
          controller.enqueue(chunk);
        },
      })
    );
  }
  return (async function* () {
    for await (const chunk of source) {
      buffer.push(chunk as UIMessageChunk);
      yield chunk;
    }
  })();
}

/**
 * Reconstruct a partial assistant `UIMessage` from the raw chunks that
 * streamed before a failure — the fallback for {@link pipeChatAndCapture}
 * when a transport error abandons the stream before `onFinish` runs. Uses the
 * same {@link reduceUIMessageChunks} reducer as the boot-time replay path. Returns
 * `undefined` if there's nothing to assemble or the reducer throws.
 */
async function assemblePartialFromChunks(chunks: UIMessageChunk[]): Promise<UIMessage | undefined> {
  const relevant = chunks.filter((c) => {
    const type = (c as { type?: unknown }).type;
    return typeof type === "string" && !type.startsWith("trigger:");
  });
  if (relevant.length === 0) return undefined;
  try {
    return await reduceUIMessageChunks(relevant);
  } catch {
    return undefined;
  }
}

/**
 * Pipe a `StreamTextResult` (or similar) to the chat stream and capture
 * the assistant's response message via `onFinish`.
 *
 * Combines `toUIMessageStream()` + `onFinish` callback + `chat.pipe()`.
 * Never throws on a stopped or failed stream: it returns a
 * {@link PipeAndCaptureResult} whose `message` holds any partial output
 * captured before the stop/failure, alongside a typed `status` (and `error`
 * on failure). Save the partial after a stop or error without separate
 * capture logic.
 *
 * @example
 * ```ts
 * const result = streamText({ model, messages, abortSignal: signal });
 * const { message, status, error } = await chat.pipeAndCapture(result, { signal });
 * if (message) conversation.addResponse(message);
 * if (status === "error") logger.error("turn failed", { error });
 * ```
 */
async function pipeChatAndCapture(
  source: UIMessageStreamable,
  options?: { signal?: AbortSignal; spanName?: string; originalMessages?: UIMessage[] }
): Promise<PipeAndCaptureResult> {
  let captured: UIMessage | undefined;
  let capturedFinishReason: FinishReason | undefined;
  let resolveOnFinish: () => void;
  const onFinishPromise = new Promise<void>((r) => {
    resolveOnFinish = r;
  });

  const resolvedOptions = resolveUIMessageStreamOptions();
  const uiStream = source.toUIMessageStream({
    ...resolvedOptions,
    // Thread the prior chain (incl. a spliced handover partial) so a resumed
    // tool round's tool-output chunks merge into the originating tool-call
    // instead of throwing "No tool invocation found".
    ...(options?.originalMessages ? { originalMessages: options.originalMessages } : {}),
    // Stamp a server-generated id on the start chunk, same as chat.agent's
    // pipe. Without it the AI SDK regenerates the assistant id when a
    // prepareStep injection (steering) starts a new step mid-stream, and
    // the frontend replaces the partial message — wiping the
    // pre-injection text from the UI and the captured response.
    generateMessageId: resolvedOptions.generateMessageId ?? generateMessageId,
    onFinish: ({
      responseMessage,
      finishReason,
    }: {
      responseMessage: UIMessage;
      finishReason?: FinishReason;
    }) => {
      captured = responseMessage;
      capturedFinishReason = finishReason;
      resolveOnFinish!();
    },
  });

  // Buffer chunks as they flow to the pipe so a transport failure that
  // abandons the UI stream before `onFinish` fires — the one termination path
  // that skips `onFinish` — can still reconstruct the partial. This retains
  // chunk references only; the reassembly runs solely in the failure fallback
  // below, so the happy path pays nothing extra.
  const bufferedChunks: UIMessageChunk[] = [];
  const tappedStream = tapUIMessageChunks(uiStream, bufferedChunks);

  let status: PipeAndCaptureResult["status"] = "complete";
  let error: unknown;
  try {
    await pipeChat(
      tappedStream,
      {
        signal: options?.signal,
        spanName: options?.spanName ?? "stream response",
      },
      { originalMessages: options?.originalMessages }
    );
    // The pipe can drain cleanly on a stop — the source stream just ends
    // early — so classify by the signal rather than relying on a throw.
    if (options?.signal?.aborted) {
      status = "aborted";
    }
  } catch (err) {
    if ((err instanceof Error && err.name === "AbortError") || options?.signal?.aborted) {
      status = "aborted";
    } else {
      status = "error";
      error = err;
    }
  }

  // `onFinish` fires even on abort, carrying the partial — but a hard stop can
  // prevent it from firing at all, so race it against a timeout to avoid
  // hanging the caller. Mirrors chat.agent's capture path.
  await Promise.race([onFinishPromise, new Promise<void>((r) => setTimeout(r, 2_000))]);

  // A transport failure can abandon the UI stream before `onFinish` fires, so
  // reconstruct the partial from the buffered chunks rather than losing output
  // that already streamed. Only runs when `onFinish` produced nothing.
  if (!captured && bufferedChunks.length > 0) {
    captured = await assemblePartialFromChunks(bufferedChunks);
  }

  captured = (await locals.get(chatManagedResponseKey)?.snapshot()) ?? captured;
  if (!locals.get(chatTurnContextKey)) await locals.get(chatManagedResponseKey)?.close();
  return {
    message: captured,
    status,
    finishReason: capturedFinishReason,
    ...(error !== undefined ? { error } : {}),
  };
}

/**
 * Accumulates conversation messages across turns.
 *
 * Handles the transport protocol: turn 0 sends full history (replace),
 * subsequent turns send only new messages (append), regenerate sends
 * full history minus last assistant message (replace).
 *
 * @example
 * ```ts
 * const conversation = new chat.MessageAccumulator();
 * for (let turn = 0; turn < 100; turn++) {
 *   const messages = await conversation.addIncoming(payload.messages, payload.trigger, turn);
 *   const result = streamText({ model, messages });
 *   const { message } = await chat.pipeAndCapture(result);
 *   if (message) await conversation.addResponse(message);
 * }
 * ```
 */
class ChatMessageAccumulator {
  modelMessages: ModelMessage[] = [];
  uiMessages: UIMessage[] = [];
  private _compaction?: ChatAgentCompactionOptions;
  /** The run a spliced head-start partial contributed, until its response replaces it. */
  private _handoverRun?: { id: string; run: ModelMessage[] };
  private _pendingMessages?: PendingMessagesOptions;
  private _steeringQueue: SteeringQueueEntry[] = [];
  private _pendingSteer: PendingSteer[] = [];

  constructor(options?: {
    compaction?: ChatAgentCompactionOptions;
    pendingMessages?: PendingMessagesOptions;
  }) {
    this._compaction = options?.compaction;
    this._pendingMessages = options?.pendingMessages;
  }

  /**
   * Add incoming messages from the transport payload.
   * Returns the full accumulated model messages for `streamText`.
   *
   * A tool approval or tool output from the client (a tool part with no `input`) is merged onto the
   * stored call it answers, found in the accumulator or earlier in `messages`. One that answers no
   * pending call is dropped.
   */
  async addIncoming(messages: UIMessage[], trigger: string, turn: number): Promise<ModelMessage[]> {
    const replace = turn === 0 || trigger === "regenerate-message";
    const ui = replace ? [] : [...this.uiMessages];
    const lane = replace ? [] : [...this.modelMessages];
    let appendedModelCount = 0;
    let appendedUiCount = 0;
    let rebuild = replace;
    for (const raw of messages) {
      const message = raw.role === "assistant" ? cleanupAbortedParts(raw) : raw;
      const resolved = resolveClientToolResolution(message, ui);
      if (!resolved) {
        logger.warn(
          "chat.MessageAccumulator: dropped an incoming message that answers no pending tool call",
          { messageId: message.id }
        );
        continue;
      }
      if (resolved !== message) {
        const idx = ui.findIndex((m) => m.id === resolved.id);
        const previous = ui[idx]!;
        ui[idx] = mergeIncomingIntoHydrated(previous, resolved);
        // The lane's tail is only this message's place when nothing came after it
        // before this call's own appends.
        const isLast = idx === ui.length - 1 - appendedUiCount;
        if (
          !rebuild &&
          !(await replaceModelRun(lane, previous, ui[idx]!, appendedModelCount, undefined, isLast))
        ) {
          rebuild = true;
        }
        continue;
      }
      ui.push(message);
      if (!rebuild) {
        appendedUiCount++;
        const converted = await toModelMessages([message]);
        lane.push(...converted);
        appendedModelCount += converted.length;
      }
    }

    this.uiMessages = ui;
    this.modelMessages = rebuild ? await toModelMessages(ui) : lane;
    return this.modelMessages;
  }

  /**
   * Add the assistant's response to the accumulator.
   * Call after `pipeAndCapture` with the captured response.
   */
  /**
   * Replace all accumulated messages (for compaction).
   * Converts UIMessages to ModelMessages internally.
   */
  async setMessages(uiMessages: UIMessage[]): Promise<void> {
    this.uiMessages = [...uiMessages];
    this.modelMessages = await toModelMessages(uiMessages);
  }

  /**
   * Splice a `chat.headStart` handover partial into the accumulator (the warm
   * step-1 response). Dedups by `messageId` so a seeded/hydrated history that
   * already carries the partial isn't doubled. Seed any prior history first
   * (e.g. `setMessages(payload.headStartMessages)`). Low-level — see
   * `consumeHandover` for the wait+seed+apply convenience.
   *
   * A step the user has to answer for is spliced in its held form, and the result says
   * what to ask: when the route's own step 1 asked about a call (nothing to pass for
   * that), or the rules you pass gate it. Pass the same rules your own `streamText`
   * gets: `tools`, and AI SDK 7's `toolApproval`. A `toolApproval` function or a
   * `needsApproval` function holds without being evaluated, a `toolApproval` status
   * holds unless it is `approved`, `denied` or `not-applicable`, and `needsApproval: true` holds.
   * Rules that only your own `streamText` has are not covered. Write the asks with
   * `chat.writeHandoverApprovals(held)`, end the turn without calling `streamText`, and
   * the AI SDK runs the approved calls on the next turn. Without `tools` or
   * `toolApproval`, only a call the route asked about holds. It returns `undefined`, as for a
   * step that is not held, when a hydrated copy of the reply has already answered every call
   * awaiting the user: continue with `streamText`, which runs an approved call that has no result.
   */
  applyHandover(
    signal: { partialAssistantMessage: ModelMessage[]; messageId?: string },
    rules?: HandoverApprovalRules
  ): HeldHandover | undefined {
    const step = holdHandoverPartial(signal.partialAssistantMessage, rules ?? {});
    const held = step.holds ? step : undefined;
    this._handoverRun = spliceHandoverPartial(this.modelMessages, this.uiMessages, {
      ...signal,
      partialAssistantMessage: held ? held.partial : signal.partialAssistantMessage,
    });
    if (!held) return undefined;
    // A partial the hydrated chain already carries is not spliced again, but the step still holds:
    // the turn must not call `streamText` on a step the user has to answer for.
    const messageId = this._handoverRun?.id ?? signal.messageId;
    if (messageId === undefined) return undefined;
    // A step with nothing left awaiting the user (a hydrated copy already answered it) is not held.
    const status = heldReplyStatus(this.uiMessages, messageId, held.partial, held.asked);
    if (!status.waiting) return undefined;
    return {
      messageId,
      asked: status.asked,
      ...(status.settled.length > 0 ? { settled: status.settled } : {}),
    };
  }

  /**
   * One-call `chat.headStart` handover for a custom-agent loop: waits for the
   * handover signal, seeds prior history from `payload.headStartMessages`,
   * applies the warm step-1 partial, and reports what to do next.
   *
   * Returns `{ isFinal, skipped, held }`:
   * - `skipped: true` — not a `handover-prepare` run, the wait idled out, or the
   *   warm handler aborted. Exit the run without a turn.
   * - `isFinal: true` — step 1 IS the response (pure text), or the step is held for
   *   the user (`held` is `true`). Write turn-complete and continue; do not call
   *   `streamText`.
   * - `held: true` — the step needs the user. The requests are already written to the
   *   chat stream; the user's answers arrive as the next message, and `streamText` runs
   *   the approved calls then. Absent otherwise. `chat.createSession` reports the same
   *   `held` on `turn.handover`.
   * - `isFinal: false` — fall through to `streamText`, which runs the pending
   *   tool round handed over from step 1.
   *
   * A step the user has to answer for is held: when the route's own step 1 asked about
   * a call, or the rules you pass gate it. Pass the same rules your own `streamText`
   * gets, `tools` and AI SDK 7's `toolApproval` (see {@link HandoverApprovalRules}):
   * a function rule holds without being evaluated, and rules that only your own
   * `streamText` has are not covered. Without them, only a call the route asked about
   * holds.
   */
  async consumeHandover(
    options: {
      payload: {
        trigger?: string;
        idleTimeoutInSeconds?: number;
        headStartMessages?: UIMessage[];
      };
      idleTimeoutInSeconds?: number;
      timeout?: string;
    } & HandoverApprovalRules
  ): Promise<{ isFinal: boolean; skipped: boolean; held?: boolean }> {
    const signal = await waitForHandover({
      payload: options.payload,
      idleTimeoutInSeconds: options.idleTimeoutInSeconds,
      timeout: options.timeout,
    });
    if (!signal || signal.kind === "handover-skip") {
      return { isFinal: false, skipped: true };
    }
    if (options.payload.headStartMessages && options.payload.headStartMessages.length > 0) {
      await this.setMessages(options.payload.headStartMessages);
    }
    const held = this.applyHandover(signal, {
      tools: options.tools,
      toolApproval: options.toolApproval,
    });
    if (held) {
      await writeHandoverApprovals(held);
      return { isFinal: true, skipped: false, held: true };
    }
    return { isFinal: signal.isFinal, skipped: false };
  }

  async addResponse(response: UIMessage): Promise<void> {
    const inlineIds = new Set(steeringMarkers([response]).flatMap((m) => m.messageIds));
    for (const entry of this._pendingSteer.splice(0)) {
      if (!inlineIds.has(entry.ui.id)) continue;
      // absorbSteering is public and updates context immediately. Move just
      // those exact appended objects into the response's chronological run;
      // never rebuild a possibly compacted lane from the UI transcript.
      for (const message of entry.model) {
        const index = this.modelMessages.lastIndexOf(message);
        if (index !== -1) this.modelMessages.splice(index, 1);
      }
    }
    if (!response.id) {
      response = { ...response, id: generateMessageId() };
    }
    // Tool-approval and handover-resume continuations reuse the trailing
    // assistant's ID (via originalMessages on the pipe), so the captured
    // response can carry the same ID as a message already in the chain
    // (e.g. a spliced handover partial). Replace in place instead of pushing
    // a duplicate, mirroring the chat.agent accumulator.
    const existingIdx = this.uiMessages.findIndex((m) => m.id === response.id);
    if (existingIdx !== -1) {
      const previous = this.uiMessages[existingIdx]!;
      this.uiMessages[existingIdx] = response;
      const handoverRun =
        this._handoverRun && this._handoverRun.id === previous.id
          ? this._handoverRun.run
          : undefined;
      if (handoverRun) this._handoverRun = undefined;
      try {
        if (!(await replaceModelRun(this.modelMessages, previous, response, 0, handoverRun))) {
          this.modelMessages = await toModelMessages(
            this.uiMessages.map((m) => stripProviderMetadata(m))
          );
        }
      } catch {
        // Conversion failed — leave the existing model messages in place
      }
      return;
    }
    this.uiMessages.push(response);
    try {
      const msgs = await toModelMessages([stripProviderMetadata(response)]);
      this.modelMessages.push(...msgs);
    } catch {
      // Conversion failed — skip model message accumulation for this response
    }
  }

  /**
   * Queue a message for injection via `prepareStep`. Call from a
   * `messagesInput.on()` listener when a message arrives during streaming.
   */
  steer(message: UIMessage, modelMessages?: ModelMessage[]): void {
    if (modelMessages) {
      this._steeringQueue.push({ uiMessage: message, modelMessages });
    } else {
      // Defer conversion — will be done in prepareStep if needed
      this._steeringQueue.push({ uiMessage: message, modelMessages: [] });
    }
  }

  /**
   * Queue a message for injection, converting to model messages automatically.
   */
  async steerAsync(message: UIMessage): Promise<void> {
    const modelMsgs = await toModelMessages([message]);
    this._steeringQueue.push({ uiMessage: message, modelMessages: modelMsgs });
  }

  /**
   * Record the messages a steering drain consumed.
   *
   * The drain only puts them in this step's prompt, so without this they
   * shape one answer and then exist in neither lane: not in `uiMessages`,
   * which is what an app persists from, and not in `modelMessages`, which is
   * what every later turn sends.
   *
   * Both lanes are appended to. The model lane is never reconverted from the
   * UI lane, because `compactIfNeeded` replaces it with a summary and leaves
   * the UI lane whole: a reconversion would restore everything the summary
   * replaced.
   */
  async absorbSteering(claimed: UIMessage[], injected?: ModelMessage[]): Promise<void> {
    const fresh = claimed.filter((m) => !this.uiMessages.some((e) => e.id === m.id));
    if (fresh.length === 0) return;
    this.uiMessages.push(...fresh);
    // Record what the model received. Only when the whole batch is new is
    // `injected` known to describe exactly these messages.
    const model =
      injected && fresh.length === claimed.length ? injected : await toModelMessages(fresh);
    this.modelMessages.push(...model);
    for (const ui of fresh) this._pendingSteer.push({ ui, model: modelFormOf(ui, fresh, model) });
  }

  /**
   * Get and clear unconsumed steering messages.
   */
  drainSteering(): UIMessage[] {
    const result = this._steeringQueue.map((e) => e.uiMessage);
    this._steeringQueue = [];
    return result;
  }

  /**
   * Returns a `prepareStep` function that handles both compaction and
   * pending message injection. Pass to `streamText({ prepareStep: conversation.prepareStep() })`.
   */
  prepareStep():
    | ((args: {
        messages: ModelMessage[];
        steps: CompactionStep[];
      }) => Promise<{ messages: ModelMessage[] } | undefined>)
    | undefined {
    if (!this._compaction && !this._pendingMessages) return undefined;
    const comp = this._compaction;
    const pm = this._pendingMessages;
    const queue = this._steeringQueue;

    return retainStepMessages(
      async ({
        messages,
        steps,
        responseMessages,
      }: {
        messages: ModelMessage[];
        steps: CompactionStep[];
        responseMessages?: ModelMessage[];
      }) => {
        let resultMessages: ModelMessage[] | undefined;

        // 1. Compaction
        if (comp) {
          const result = await chatCompact(messages, steps, {
            responseMessages,
            shouldCompact: comp.shouldCompact,
            summarize: innerSummarize(comp, steps),
          });
          if (result.type !== "skipped") {
            resultMessages = result.messages;
          }
        }

        // 2. Pending message injection
        if (pm) {
          const { injected, claimed } = await drainSteeringQueue(
            pm,
            resultMessages ?? messages,
            steps,
            queue
          );
          await this.absorbSteering(claimed, injected);
          if (injected.length > 0) {
            resultMessages = [...(resultMessages ?? messages), ...injected];
          }
        }

        return resultMessages ? { messages: resultMessages } : undefined;
      }
    );
  }

  /**
   * Run outer-loop compaction if needed. Call after adding the response
   * and capturing usage. Pass the LAST step's usage
   * (`(await result.steps).at(-1)?.usage`), which is the context the model held on
   * its final call. `result.usage` is that on AI SDK 6 but the turn's sum on AI SDK 7,
   * so read `steps`. The turn's sum (`result.totalUsage` on AI SDK 6, `result.usage`
   * on AI SDK 7) belongs in `context.turnUsage`. Applies
   * `compactModelMessages` and `compactUIMessages` callbacks if configured.
   *
   * @returns `true` if compaction was performed, `false` otherwise.
   */
  async compactIfNeeded(
    usage: LanguageModelUsage | undefined,
    context?: {
      chatId?: string;
      turn?: number;
      clientData?: unknown;
      /** The whole turn summed over its steps (`result.totalUsage`). */
      turnUsage?: LanguageModelUsage;
      totalUsage?: LanguageModelUsage;
    }
  ): Promise<boolean> {
    if (!this._compaction || !usage) return false;

    // An explicit context wins; inside a chat turn the turn's own fills in what it leaves out.
    const turnContext = chatEventContext();
    const eventContext = {
      chatId: context?.chatId ?? turnContext.chatId,
      turn: context?.turn ?? turnContext.turn,
      clientData: context?.clientData ?? turnContext.clientData,
    };

    const shouldTrigger = await this._compaction.shouldCompact({
      messages: this.modelMessages,
      totalTokens: usage.totalTokens,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      usage,
      turnUsage: context?.turnUsage,
      totalUsage: context?.totalUsage,
      ...eventContext,
      source: "outer",
    });

    if (!shouldTrigger) return false;

    const summary = await this._compaction.summarize({
      messages: this.modelMessages,
      usage,
      totalUsage: context?.totalUsage,
      ...eventContext,
      source: "outer",
    });

    const compactEvent: CompactMessagesEvent = {
      summary,
      uiMessages: this.uiMessages,
      modelMessages: this.modelMessages,
      chatId: eventContext.chatId ?? "",
      turn: eventContext.turn ?? 0,
      clientData: eventContext.clientData,
      source: "outer",
    };

    this.modelMessages = this._compaction.compactModelMessages
      ? await this._compaction.compactModelMessages(compactEvent)
      : [
          {
            role: "assistant" as const,
            content: [{ type: "text" as const, text: `[Conversation summary]\n\n${summary}` }],
          },
        ];

    if (this._compaction.compactUIMessages) {
      this.uiMessages = await this._compaction.compactUIMessages(compactEvent);
    }

    return true;
  }
}

// ---------------------------------------------------------------------------
// chat.createSession — async iterator for chat turns
// ---------------------------------------------------------------------------

export type ChatSessionOptions = {
  /** Run-level cancel signal (from task context). */
  signal: AbortSignal;
  /** Seconds to stay idle between turns before suspending. @default 30 */
  idleTimeoutInSeconds?: number;
  /** Duration string for suspend timeout. @default "1h" */
  timeout?: string;
  /** Max turns before ending. @default 100 */
  maxTurns?: number;
  /**
   * What to do when the session's `externalDeploymentId` no longer names this deployment.
   * `"follow"` (default) hands over at the next turn boundary; `"hold"` stays put.
   * `"follow-mid-turn"` is `"follow"`, and a turn running below the skew protection threshold
   * also moves to the current deployment at its next step (through `turn.prepareStep()` or
   * `chat.handOverAtStep()`).
   */
  versionSkew?: ChatVersionSkewPolicy;
  /** Automatic context compaction — same options as `chat.agent({ compaction })`. */
  compaction?: ChatAgentCompactionOptions;
  /** Configure mid-execution message injection — same options as `chat.agent({ pendingMessages })`. */
  pendingMessages?: PendingMessagesOptions;
  /**
   * The tool set your `streamText` gets, to hold a Head Start first turn that needs the user: a
   * tool's `needsApproval` (`true`, or a function, which is held without being evaluated) gates its
   * calls. Pass the same rules your own `streamText` gets; rules only it has are not covered. When
   * the route's own step 1 asked about a call, or these rules gate one, the first turn is held:
   * `turn.handover` is `{ isFinal: true, held: true }`, `turn.complete()` with no source writes
   * the approval requests and ends the turn, and the AI SDK runs the approved calls on the next
   * turn. Without `tools` or `toolApproval`, only a call the route asked about holds.
   */
  tools?: ToolSet;
  /** AI SDK 7's `toolApproval` option, as for `tools`: a function or a non-skipping status holds. */
  toolApproval?: unknown;
};

export type ChatTurn<TClientData = unknown> = {
  /** Turn number (0-indexed). */
  number: number;
  /** Chat session ID. */
  chatId: string;
  /** What triggered this turn. */
  trigger: string;
  /** Client data from the transport (`metadata` field on the wire payload). */
  clientData: TClientData;
  /** Full accumulated model messages — pass directly to `streamText`. */
  readonly messages: ModelMessage[];
  /** Full accumulated UI messages — use for persistence. */
  readonly uiMessages: UIMessage[];
  /** Combined stop+cancel AbortSignal (fresh each turn). */
  signal: AbortSignal;
  /** Whether the user stopped generation this turn. */
  readonly stopped: boolean;
  /** Whether this is a continuation run. */
  continuation: boolean;
  /** Token usage from the previous turn. Undefined on turn 0. */
  previousTurnUsage?: LanguageModelUsage;
  /** Cumulative token usage across all completed turns so far. */
  totalUsage: LanguageModelUsage;
  /**
   * Set on the first turn of a `chat.headStart` handover; `null` otherwise.
   * When `isFinal` is true the warm step-1 IS the response — call
   * `turn.complete()` with no argument (don't call `streamText`). When false,
   * call `streamText` as usual; it runs the handed-over tool round. `held: true`
   * comes with `isFinal: true` when the step needs the user's approval: the
   * requests are written for you, and `streamText` runs the approved calls on the
   * next turn. `consumeHandover` reports the same `held`.
   */
  handover: { isFinal: boolean; held?: boolean } | null;
  /**
   * True once `turn.complete()` handed this turn to a run on a newer version at a step boundary
   * (`versionSkew: "follow-mid-turn"` below a skew protection threshold, or `chat.requestUpgrade()`
   * during the turn). The response it returned is
   * the reply so far: the new run finishes it under the same message id. The loop ends at the next
   * `next()`.
   */
  readonly handedOver: boolean;

  /**
   * Replace accumulated messages (for compaction). Takes UIMessages and
   * converts to ModelMessages internally. After calling this, `turn.messages`
   * reflects the compacted history.
   */
  setMessages(uiMessages: UIMessage[]): Promise<void>;

  /**
   * Easy path: pipe stream, capture response, accumulate it,
   * clean up aborted parts if stopped, and write turn-complete chunk.
   *
   * Call with no argument on a head-start final turn (`turn.handover?.isFinal`)
   * — the warm step-1 partial is already the response, so there's nothing to pipe.
   */
  complete(source?: UIMessageStreamable): Promise<UIMessage | undefined>;

  /**
   * Manual path: just write turn-complete chunk.
   * Use when you've already piped and accumulated manually.
   */
  done(): Promise<void>;

  /**
   * Add the response to the accumulator manually.
   * Use with `chat.pipeAndCapture` when you need control between pipe and done.
   */
  addResponse(response: UIMessage): Promise<void>;

  /**
   * Returns a `prepareStep` function that handles both compaction and
   * pending message injection. Pass to `streamText({ prepareStep: turn.prepareStep() })`.
   * Only needed when not using `chat.toStreamTextOptions()` (which auto-injects it).
   */
  prepareStep():
    | ((args: {
        messages: ModelMessage[];
        steps: CompactionStep[];
      }) => Promise<{ messages: ModelMessage[] } | undefined>)
    | undefined;
};

function trackActiveChatSessionIterator<TTurn>(
  iterator: AsyncIterator<TTurn>
): AsyncIterator<TTurn> {
  locals.set(chatActiveSessionIteratorsKey, (locals.get(chatActiveSessionIteratorsKey) ?? 0) + 1);
  let active = true;
  let closing = false;
  let activeNextCalls = 0;
  let closePromise: Promise<IteratorResult<TTurn>> | undefined;
  const nextSettledWaiters = new Set<() => void>();

  function finish() {
    if (!active) return;
    active = false;
    const remaining = Math.max((locals.get(chatActiveSessionIteratorsKey) ?? 1) - 1, 0);
    locals.set(chatActiveSessionIteratorsKey, remaining);
  }

  function settleNextCall() {
    activeNextCalls = Math.max(activeNextCalls - 1, 0);
    if (activeNextCalls > 0) return;

    for (const resolve of nextSettledWaiters) {
      resolve();
    }
    nextSettledWaiters.clear();
  }

  function waitForNextCalls(): Promise<void> {
    if (activeNextCalls === 0) return Promise.resolve();
    return new Promise((resolve) => nextSettledWaiters.add(resolve));
  }

  function closeIterator(): Promise<IteratorResult<TTurn>> {
    closing = true;
    if (!closePromise) {
      closePromise = (async () => {
        // A blocked next() can install a new message listener after it resumes.
        // Let every started call settle, then make the inner cleanup final.
        await waitForNextCalls();
        try {
          return iterator.return
            ? await iterator.return()
            : { done: true as const, value: undefined };
        } finally {
          finish();
        }
      })();
    }
    return closePromise;
  }

  return {
    async next() {
      if (closing) {
        return { done: true as const, value: undefined };
      }

      activeNextCalls++;
      let result: IteratorResult<TTurn>;
      try {
        result = await iterator.next();
      } catch (error) {
        settleNextCall();
        try {
          await closeIterator();
        } catch {
          // Preserve the original iterator error after best-effort cleanup.
        }
        throw error;
      }

      settleNextCall();
      if (result.done) {
        try {
          await closeIterator();
        } catch {
          // The inner next() already ended cleanly; cleanup remains best-effort.
        }
      } else if (closing) {
        // return() won the race. Do not expose a turn the caller has already
        // abandoned; without a new turn-complete boundary its input remains
        // replayable by the continuation run.
        return { done: true as const, value: undefined };
      }
      return result;
    },
    return() {
      return closeIterator();
    },
  };
}

/**
 * Create a chat session that yields turns as an async iterator.
 *
 * Handles: preload wait, stop signals, message accumulation, turn-complete
 * signaling, and idle/suspend between turns. You control: initialization,
 * model/tool selection, persistence, and any custom per-turn logic.
 *
 * Call from inside a `chat.customAgent()` run — the wrapper binds the
 * backing Session that the iterator's stop signal and message channels
 * resolve to. (A plain `task()` does not bind it, so `createSession`
 * would throw "session handle is not initialized".)
 *
 * @example
 * ```ts
 * import { chat, type ChatTaskWirePayload } from "@trigger.dev/sdk/ai";
 * import { streamText } from "ai";
 * import { openai } from "@ai-sdk/openai";
 *
 * export const myChat = chat.customAgent({
 *   id: "my-chat",
 *   run: async (payload: ChatTaskWirePayload, { signal }) => {
 *     const session = chat.createSession(payload, { signal });
 *
 *     for await (const turn of session) {
 *       const result = streamText({
 *         model: openai("gpt-4o"),
 *         messages: turn.messages,
 *         abortSignal: turn.signal,
 *       });
 *       await turn.complete(result);
 *     }
 *   },
 * });
 * ```
 */
function createChatSession<TClientData = unknown>(
  payload: ChatTaskWirePayload<UIMessage, TClientData>,
  options: ChatSessionOptions
): AsyncIterable<ChatTurn<TClientData>> {
  const {
    signal: runSignal,
    idleTimeoutInSeconds: sessionIdleTimeoutOpt,
    timeout = "1h",
    maxTurns = 100,
    compaction: sessionCompaction,
    pendingMessages: sessionPendingMessages,
    versionSkew: sessionVersionSkew,
  } = options;

  const idleTimeoutInSeconds = sessionIdleTimeoutOpt ?? 30;
  assertSandboxAllowsVersionSkew(
    sessionVersionSkew,
    locals.get(chatSandboxedRunKey) === true,
    "chat.createSession()"
  );

  return {
    [Symbol.asyncIterator]() {
      let currentPayload = payload;
      let turn = -1;
      // Created on the first next() call, AFTER the resume-cursor seed —
      // createStopSignal attaches the `.in` SSE tail, and attaching
      // before the seed replays every record from seq 0 (the seed is a
      // no-op when the chatCustomAgent wrapper already ran it).
      let stop!: ReturnType<typeof createStopSignal>;
      let booted = false;
      const accumulator = new ChatMessageAccumulator();
      let previousTurnUsage: LanguageModelUsage | undefined;
      let cumulativeUsage: LanguageModelUsage = emptyUsage();
      // The current turn's message subscription — detached defensively at the
      // top of next() in case user code threw without complete()/done().
      let activeMsgSub: ChatMessageSubscription | undefined;
      // Mid-turn handover: the listener of the running turn, whether a turn was handed over (the
      // loop then ends), and the turn this run continues (read at a continuation boot).
      let stopTurnHandover: (() => void) | undefined;
      let handedOverTurn = false;
      let resumedHandover: Awaited<ReturnType<typeof readHandedOverTurn>>;

      const iterator: AsyncIterator<ChatTurn<TClientData>> = {
        async next(): Promise<IteratorResult<ChatTurn<TClientData>>> {
          activeMsgSub?.off();
          activeMsgSub = undefined;
          stopTurnHandover?.();
          stopTurnHandover = undefined;
          if (handedOverTurn) {
            stop?.cleanup();
            return { done: true, value: undefined };
          }
          if (!booted) {
            booted = true;
            if (currentPayload.continuation === true && !currentPayload.message) {
              resumedHandover = await readHandedOverTurn(currentPayload.chatId);
            }
            await installChatInputRouter(currentPayload.chatId, {
              resuming: Boolean(currentPayload.continuation),
              replayWindowEnd: resumedHandover?.lastSeqNum,
            });
            // The continued turn answers this message and already holds the injected ones, so
            // the router must not also deliver them. Marked here rather than through the
            // install: `chat.customAgent` attaches the router before the loop starts, and the
            // tail may have queued the records already.
            if (resumedHandover) {
              const router = chatInputRouter();
              const seqs = [
                ...(resumedHandover.answered ? [resumedHandover.answered.seqNum] : []),
                ...resumedHandover.injected.map((entry) => entry.seqNum),
              ];
              router.markRecovered(seqs);
              for (const seq of seqs) router.take(CHAT_ROUTE_MESSAGES, seq);
            }
            stop = createStopSignal();
          }
          turn++;
          // Turn 0 of a run that continues a handed-over turn: the reply so far and the message
          // it answers seed the accumulator, and the turn runs at once with no new message.
          const resumingTurn = turn === 0 ? resumedHandover : undefined;
          if (resumingTurn) {
            currentPayload = {
              ...currentPayload,
              trigger: "submit-message",
              message: resumingTurn.answered?.message,
            };
            // These messages are part of this turn; nothing else will dispatch them.
            if (resumingTurn.answered) {
              chatInputRouter().settleRecovered(resumingTurn.answered.seqNum);
            }
            for (const entry of resumingTurn.injected) {
              chatInputRouter().settleRecovered(entry.seqNum);
            }
          }

          // Head-start handover: the server triggered this run with
          // `trigger: "handover-prepare"` and signals the warm step-1 partial on
          // `session.in`. Wait for it BEFORE any `messagesInput.waitWithIdleTimeout`
          // (that facade consumes-and-discards non-message chunks and would swallow
          // the signal). Turn-0 only — continuation boots never carry this trigger.
          let handoverThisTurn: { isFinal: boolean; held?: boolean } | null = null;
          let heldHandover: HeldHandover | undefined;
          let pendingHandoverSignal: HandoverSignal | null = null;
          if (turn === 0 && currentPayload.trigger === "handover-prepare") {
            const signal = await waitForHandover({
              payload: currentPayload,
              idleTimeoutInSeconds:
                sessionIdleTimeoutOpt ??
                currentPayload.idleTimeoutInSeconds ??
                idleTimeoutInSeconds,
              timeout,
            });
            if (!signal || signal.kind === "handover-skip" || runSignal.aborted) {
              stop.cleanup();
              return { done: true, value: undefined };
            }
            pendingHandoverSignal = signal;
            handoverThisTurn = { isFinal: signal.isFinal };
            // Rewrite to a normal first-turn message turn so the rest of the loop
            // (steering setup, addIncoming, turnObj) runs unchanged.
            currentPayload = { ...currentPayload, trigger: "submit-message", message: undefined };
          }

          // First turn: wait when the boot payload carries no message.
          // Preload boots wait for the first real message; continuation
          // boots (fresh run via `ensureRunForSession` / end-and-continue)
          // arrive with the sticky boot-payload fields stripped, so running
          // a turn immediately would invoke the model with no user input.
          const isMessagelessContinuationBoot =
            currentPayload.continuation === true && !currentPayload.message && !resumingTurn;
          if (
            turn === 0 &&
            (currentPayload.trigger === "preload" || isMessagelessContinuationBoot)
          ) {
            const result = await messagesInput.waitWithIdleTimeout({
              idleTimeoutInSeconds:
                sessionIdleTimeoutOpt ?? currentPayload.idleTimeoutInSeconds ?? 30,
              timeout,
              spanName:
                currentPayload.trigger === "preload"
                  ? "first message"
                  : "first message (continuation)",
            });
            if (!result.ok || runSignal.aborted) {
              stop.cleanup();
              return { done: true, value: undefined };
            }
            const continuationBoot = isMessagelessContinuationBoot;
            currentPayload = result.output as ChatTaskWirePayload<UIMessage, TClientData>;
            // Preserve the continuation flag — the wire payload of the next
            // message doesn't carry it, and `turn.continuation` is how the
            // user knows to seed history (e.g. `turn.setMessages(stored)`).
            if (continuationBoot && currentPayload.continuation === undefined) {
              currentPayload = { ...currentPayload, continuation: true };
            }
          }

          /**
           * Subsequent turns take the next message from the router. A record
           * that arrived mid-turn is already queued there, so this returns it
           * without suspending.
           */
          if (turn > 0) {
            if (locals.get(chatCloseRequestedKey)) {
              await performChatClose();
              stop.cleanup();
              return { done: true, value: undefined };
            }

            // chat.requestUpgrade() / chat.endRun() — exit before waiting
            if (locals.get(chatUpgradeRequestedKey) || locals.get(chatEndRunRequestedKey)) {
              if (locals.get(chatUpgradeRequestedKey)) {
                await persistUpgradeHandoff();
              }
              stop.cleanup();
              return { done: true, value: undefined };
            }

            const next = await messagesInput.waitWithIdleTimeout({
              idleTimeoutInSeconds,
              timeout,
              spanName: "next message",
            });
            if (!next.ok || runSignal.aborted) {
              stop.cleanup();
              return { done: true, value: undefined };
            }
            /**
             * The facade validated `clientData` against the configured schema
             * before returning, so the parsed shape is what arrives here. The
             * cast carries that across the untyped wire payload boundary.
             */
            currentPayload = next.output as typeof currentPayload;
          }

          // Check limits
          if (turn >= maxTurns || runSignal.aborted) {
            stop.cleanup();
            return { done: true, value: undefined };
          }

          // Reset stop signal for this turn
          stop.reset();
          // Listen for the handover signal while this turn runs (see chat.agent's turn loop).
          const listening = listenForTurnHandover(sessionVersionSkew);
          const turnHandover = listening.turnHandover;
          if (resumingTurn) turnHandover.stepOffset = resumingTurn.steps;
          stopTurnHandover = listening.stop;
          // A stop sent while the previous run handed this turn over.
          const pausedStop = new AbortController();
          if (resumingTurn?.stopped) pausedStop.abort("stopped");

          // Reset per-turn state
          await locals.get(chatManagedResponseKey)?.close();
          locals.set(chatManagedResponseKey, undefined);
          locals.set(chatManagedResponseActiveKey, true);
          // Set up steering queue and pending messages config in locals
          // so toStreamTextOptions() auto-injects prepareStep for steering
          const turnSteeringQueue: SteeringQueueEntry[] = [];
          locals.set(chatSteeringQueueKey, turnSteeringQueue);
          if (sessionPendingMessages) {
            locals.set(chatPendingMessagesKey, sessionPendingMessages);
          }
          locals.set(chatTurnContextKey, {
            chatId: currentPayload.chatId,
            turn,
            continuation: currentPayload.continuation ?? false,
            clientData: currentPayload.metadata,
          });

          /**
           * Only attached when there is a steering config to feed. Without one a
           * mid-turn message stays queued on the router, which is what keeps the
           * resume floor behind it.
           */
          const handleSteeringMessage = async (
            msg: ChatTaskWirePayload,
            seqNum: number | undefined,
            isActive: () => boolean = () => true
          ) => {
            const lastUIMessage = msg.message;
            if (lastUIMessage && lastUIMessage.role === "user") {
              if (sessionPendingMessages?.onReceived) {
                try {
                  await sessionPendingMessages.onReceived({
                    message: lastUIMessage,
                    chatId: currentPayload.chatId,
                    turn,
                    clientData: chatEventContext().clientData,
                  });
                } catch {
                  /* non-fatal */
                }
              }
              if (!isActive()) return;
              try {
                const modelMsgs = await toModelMessages([lastUIMessage]);
                turnSteeringQueue.push({
                  uiMessage: lastUIMessage,
                  modelMessages: modelMsgs,
                  seqNum,
                });
              } catch {
                /* non-fatal */
              }
            }
          };

          const sessionMsgSub: ChatMessageSubscription | undefined = sessionPendingMessages
            ? locals.get(chatCustomAgentClientDataParserKey)
              ? observeValidatedChatMessages((msg, seqNum, isActive) =>
                  handleSteeringMessage(msg, seqNum, isActive)
                )
              : chatInputRouter().observe(CHAT_ROUTE_MESSAGES, (record) => {
                  const msg = (record.data as Extract<ChatInputChunk, { kind: "message" }>).payload;
                  void handleSteeringMessage(msg, record.seqNum);
                })
            : undefined;
          activeMsgSub = sessionMsgSub;

          // Accumulate messages. Slim wire: pass the single delta message as
          // a 0-or-1-length array. The accumulator's behavior is unchanged —
          // it still appends user messages and reconverts on regenerate.
          const incomingForAccumulator: UIMessage[] = currentPayload.message
            ? [currentPayload.message]
            : [];
          const trailingBeforeIncoming = accumulator.uiMessages.at(-1);
          const _messages = await accumulator.addIncoming(
            incomingForAccumulator,
            currentPayload.trigger,
            turn
          );
          // A tool answer from the client (an approval, or a tool result) merges onto the
          // assistant message that holds the call, which becomes a new object under the same id.
          // That holds for any pending call, not only a held head start step, so when that message
          // is the last one, this turn's stream continues it.
          const trailingAfterIncoming = accumulator.uiMessages.at(-1);
          const continuedAssistantId =
            trailingBeforeIncoming?.role === "assistant" &&
            trailingAfterIncoming !== trailingBeforeIncoming &&
            trailingAfterIncoming?.id === trailingBeforeIncoming.id
              ? trailingAfterIncoming.id
              : undefined;

          // Apply the head-start handover AFTER addIncoming — turn-0 addIncoming
          // replaces accumulator state, which would wipe a pre-applied splice.
          // Seed prior history first, then splice the warm step-1 partial.
          if (pendingHandoverSignal) {
            const priorHistory = currentPayload.headStartMessages as UIMessage[] | undefined;
            if (priorHistory && priorHistory.length > 0) {
              await accumulator.setMessages(priorHistory);
            }
            heldHandover = accumulator.applyHandover(pendingHandoverSignal, {
              tools: options.tools,
              toolApproval: options.toolApproval,
            });
            // A held step ends the turn on the handed-over message, like a final reply.
            if (heldHandover) handoverThisTurn = { isFinal: true, held: true };
          }
          if (resumingTurn) {
            // The injected messages sit before the reply, where its markers render them.
            await accumulator.setMessages([
              ...accumulator.uiMessages,
              ...resumingTurn.injected.map((entry) => entry.message),
              resumingTurn.partial,
            ]);
          }

          // A handed-over reply is continued here, never moved again before its next step (as in
          // chat.agent's resumed turn).
          if (!resumingTurn) {
            await followSessionPin(currentPayload.chatId, sessionVersionSkew);
          }

          // chat.requestUpgrade() called before this turn — signal transport and exit
          if (locals.get(chatUpgradeRequestedKey)) {
            await writeUpgradeRequiredChunk();
            sessionMsgSub?.off();
            stop.cleanup();
            return { done: true, value: undefined };
          }

          const combinedSignal = AbortSignal.any([runSignal, stop.signal, pausedStop.signal]);

          const turnObj: ChatTurn<TClientData> = {
            number: turn,
            chatId: currentPayload.chatId,
            trigger: currentPayload.trigger,
            clientData: currentPayload.metadata as TClientData,
            get messages() {
              return accumulator.modelMessages;
            },
            get uiMessages() {
              return accumulator.uiMessages;
            },
            signal: combinedSignal,
            get stopped() {
              return (stop.signal.aborted || pausedStop.signal.aborted) && !runSignal.aborted;
            },
            continuation: currentPayload.continuation ?? false,
            previousTurnUsage,
            totalUsage: cumulativeUsage,
            handover: handoverThisTurn,
            get handedOver() {
              return handedOverTurn;
            },

            async setMessages(uiMessages: UIMessage[]) {
              // A continued turn keeps the reply so far last, whatever history the caller seeds.
              const partial = resumingTurn?.partial;
              await accumulator.setMessages(
                partial && !uiMessages.some((m) => m.id === partial.id)
                  ? [...uiMessages, partial]
                  : uiMessages
              );
            },

            async complete(source?: UIMessageStreamable) {
              // Head-start final turn: the warm step-1 partial is already spliced
              // into the accumulator and IS the response — nothing to pipe. Only
              // valid on a final handover; a missing source on any other turn is a
              // mistake (it would silently finalize without an assistant response).
              if (!source) {
                if (!handoverThisTurn?.isFinal) {
                  throw new Error(
                    "turn.complete() requires a stream source unless turn.handover.isFinal is true"
                  );
                }
                const response = accumulator.uiMessages.at(-1);
                if (!response || response.role !== "assistant") {
                  throw new Error("turn.complete() could not find the spliced handover response");
                }
                sessionMsgSub?.off();
                if (heldHandover) await writeHandoverApprovals(heldHandover);
                await chatWriteTurnComplete();
                return response;
              }
              // Stopped while the previous run handed this turn over: the reply ends where
              // that run left it. Nothing is piped (the source's request is already aborted).
              if (resumingTurn && pausedStop.signal.aborted) {
                sessionMsgSub?.off();
                await chatWriteTurnComplete();
                return resumingTurn.partial;
              }
              let response: UIMessage | undefined;
              const armedHandover = armTurnHandover(turnHandover, combinedSignal);
              try {
                const captured = await pipeChatAndCapture(source, {
                  signal: armedHandover.signal,
                  // On a non-final handover turn, or a turn continued from a previous run,
                  // thread the spliced partial so the new chunks merge into the same message.
                  // A turn carrying the user's answers to a held step continues that message
                  // too, so its tool outputs attach to the calls it holds. A normal turn must
                  // not pass originalMessages (it would merge the fresh response into the prior
                  // assistant message).
                  ...(handoverThisTurn || resumingTurn
                    ? { originalMessages: accumulator.uiMessages }
                    : continuedAssistantId !== undefined
                      ? // Up to the continued message, which the AI SDK reads as the last one. Found
                        // by id here: `turn.setMessages` may have moved it since the answer arrived.
                        {
                          originalMessages: accumulator.uiMessages.slice(
                            0,
                            accumulator.uiMessages
                              .map((m) => m.id)
                              .lastIndexOf(continuedAssistantId) + 1
                          ),
                        }
                      : {}),
                });
                turnHandover.handOver = undefined;
                if (runSignal.aborted) {
                  // Full cancel — don't accumulate
                  sessionMsgSub?.off();
                  await chatWriteTurnComplete();
                  return undefined;
                }
                // Handed over at a step boundary: no turn-complete.
                const handedOverAfterSteps = armedHandover.afterSteps();
                if (handedOverAfterSteps !== undefined) {
                  handedOverTurn = true;
                  stopTurnHandover?.();
                  stopTurnHandover = undefined;
                  await finishHandedOverTurn(
                    currentPayload.chatId,
                    {
                      afterSteps: handedOverAfterSteps,
                      ...(captured.message?.id ? { messageId: captured.message.id } : {}),
                    },
                    currentPayload.message?.id ?? resumedHandover?.answeredId
                  );
                  return captured.message;
                }
                // Surface a genuine stream failure to the caller. A user stop
                // (status "aborted") falls through so the partial is accumulated.
                if (captured.status === "error") {
                  if (captured.message) {
                    const partial = cleanupAbortedParts(captured.message);
                    await accumulator.addResponse(partial);
                  }
                  throw captured.error;
                }
                response = captured.message;
              } finally {
                // Detach at stream end (like the agent loop): the steering queue
                // can't inject anymore, so later arrivals must buffer for the next turn.
                sessionMsgSub?.off();
              }

              if (response) {
                const cleaned =
                  stop.signal.aborted && !runSignal.aborted
                    ? cleanupAbortedParts(response)
                    : response;
                await accumulator.addResponse(cleaned);
              }

              // Capture token usage from the streamText result. Race with a 2s
              // timeout — on stop-abort the AI SDK's totalUsage promise can hang
              // indefinitely, which would wedge the turn loop (same guard as
              // chat.agent's turn loop).
              let turnUsage: LanguageModelUsage | undefined;
              let lastStepUsage: LanguageModelUsage | undefined;
              if (typeof (source as any).totalUsage?.then === "function") {
                try {
                  const usage = (await Promise.race([
                    (source as any).totalUsage,
                    new Promise<undefined>((r) => setTimeout(() => r(undefined), 2_000)),
                  ])) as LanguageModelUsage | undefined;
                  if (usage) {
                    turnUsage = usage;
                    previousTurnUsage = usage;
                    cumulativeUsage = addUsage(cumulativeUsage, usage);
                  }
                } catch {
                  /* non-fatal */
                }
              }
              lastStepUsage = await readLastStepUsage(source);

              // Outer-loop compaction (same logic as chat.agent)
              if (sessionCompaction && turnUsage && !turnObj.stopped) {
                const contextUsage = lastStepUsage ?? turnUsage;
                const shouldTrigger = await sessionCompaction.shouldCompact({
                  messages: accumulator.modelMessages,
                  totalTokens: contextUsage.totalTokens,
                  inputTokens: contextUsage.inputTokens,
                  outputTokens: contextUsage.outputTokens,
                  usage: contextUsage,
                  turnUsage,
                  totalUsage: cumulativeUsage,
                  ...chatEventContext(),
                  source: "outer",
                });

                if (shouldTrigger) {
                  const summary = await sessionCompaction.summarize({
                    messages: accumulator.modelMessages,
                    usage: turnUsage,
                    totalUsage: cumulativeUsage,
                    ...chatEventContext(),
                    source: "outer",
                  });

                  const compactEvent: CompactMessagesEvent = {
                    summary,
                    uiMessages: accumulator.uiMessages,
                    modelMessages: accumulator.modelMessages,
                    chatId: currentPayload.chatId,
                    turn,
                    clientData: currentPayload.metadata,
                    source: "outer",
                  };

                  accumulator.modelMessages = sessionCompaction.compactModelMessages
                    ? await sessionCompaction.compactModelMessages(compactEvent)
                    : [
                        {
                          role: "assistant" as const,
                          content: [
                            { type: "text" as const, text: `[Conversation summary]\n\n${summary}` },
                          ],
                        },
                      ];

                  if (sessionCompaction.compactUIMessages) {
                    accumulator.uiMessages =
                      await sessionCompaction.compactUIMessages(compactEvent);
                  }
                }
              }

              sessionMsgSub?.off();
              await chatWriteTurnComplete();
              return response;
            },

            async addResponse(response: UIMessage) {
              await accumulator.addResponse(response);
            },

            async done() {
              sessionMsgSub?.off();
              await chatWriteTurnComplete();
            },

            prepareStep() {
              return retainStepMessages(
                async ({
                  messages: stepMsgs,
                  steps,
                  responseMessages,
                }: {
                  messages: ModelMessage[];
                  steps: CompactionStep[];
                  responseMessages?: ModelMessage[];
                }) => {
                  if (await handOverAtStepBoundary(steps)) return new Promise<never>(() => {});
                  let resultMessages: ModelMessage[] | undefined;

                  if (sessionCompaction) {
                    const compactResult = await chatCompact(stepMsgs, steps, {
                      responseMessages,
                      shouldCompact: sessionCompaction.shouldCompact,
                      summarize: innerSummarize(sessionCompaction, steps),
                    });
                    if (compactResult.type !== "skipped") {
                      resultMessages = compactResult.messages;
                    }
                  }

                  if (sessionPendingMessages) {
                    const { injected, claimed } = await drainSteeringQueue(
                      sessionPendingMessages,
                      resultMessages ?? stepMsgs,
                      steps,
                      turnSteeringQueue
                    );
                    await accumulator.absorbSteering(claimed, injected);
                    if (injected.length > 0) {
                      resultMessages = [...(resultMessages ?? stepMsgs), ...injected];
                    }
                  }

                  return resultMessages ? { messages: resultMessages } : undefined;
                }
              );
            },
          };

          return { done: false, value: turnObj };
        },

        async return() {
          activeMsgSub?.off();
          activeMsgSub = undefined;
          // Reached when the consumer leaves the `for await` early (`break`,
          // `return`, a throw). A `chat.close()` from the loop body would
          // otherwise be dropped: the exit that performs it lives in `next()`,
          // and `next()` is never called again.
          await performChatClose();
          // `stop` only exists once next() has booted the iterator.
          stop?.cleanup();
          return { done: true, value: undefined };
        },
      };

      return trackActiveChatSessionIterator(iterator);
    },
  };
}

// ---------------------------------------------------------------------------
// chat.local — per-run typed data with Proxy access
// ---------------------------------------------------------------------------

/** @internal Symbol for storing the locals key on the proxy target. */
const CHAT_LOCAL_KEY: unique symbol = Symbol("chatLocalKey");
/** @internal Symbol for storing the dirty-tracking locals key. */
const CHAT_LOCAL_DIRTY_KEY: unique symbol = Symbol("chatLocalDirtyKey");

// ---------------------------------------------------------------------------
// chat.local registry — tracks all declared locals for serialization
// ---------------------------------------------------------------------------

type ChatLocalEntry = { key: ReturnType<typeof locals.create>; id: string };
const chatLocalRegistry = new Set<ChatLocalEntry>();

/** @internal Run-scoped flag to ensure hydration happens at most once per run. */
const chatLocalsHydratedKey = locals.create<boolean>("chat.locals.hydrated");

/**
 * Hydrate chat.local values from subtask metadata (set by `ai.toolExecute()` or legacy `ai.tool()`).
 * Runs once per run — subsequent calls are no-ops.
 * @internal
 */
function hydrateLocalsFromMetadata(): void {
  if (locals.get(chatLocalsHydratedKey)) return;
  locals.set(chatLocalsHydratedKey, true);
  const opts = metadata.get(METADATA_KEY) as ToolCallExecutionOptions | undefined;
  if (!opts?.chatLocals) return;
  for (const [id, value] of Object.entries(opts.chatLocals)) {
    locals.set(locals.create(id), value);
  }
}

/**
 * A Proxy-backed, run-scoped data object that appears as `T` to users.
 * Includes helper methods for initialization, dirty tracking, and serialization.
 * Internal metadata is stored behind Symbols and invisible to
 * `Object.keys()`, `JSON.stringify()`, and spread.
 */
export type ChatLocal<T extends Record<string, unknown>> = T & {
  /** Initialize the local with a value. Call in `onChatStart` or `run()`. */
  init(value: T): void;
  /** Returns `true` if any property was set since the last check. Resets the dirty flag. */
  hasChanged(): boolean;
  /** Returns a plain object copy of the current value. Useful for persistence. */
  get(): T;
  readonly [CHAT_LOCAL_KEY]: ReturnType<typeof locals.create<T>>;
  readonly [CHAT_LOCAL_DIRTY_KEY]: ReturnType<typeof locals.create<boolean>>;
};

/**
 * Creates a per-run typed data object accessible from anywhere during task execution.
 *
 * Declare at module level, then initialize inside `onBoot` (recommended — fires
 * on every fresh worker including continuation runs). Do NOT initialize in
 * `onChatStart` alone: `onChatStart` only fires on the chat's very first
 * message, so `chat.local` would be uninitialized on continuation runs and
 * `run()` would throw.
 *
 * Multiple locals can coexist — each gets its own isolated run-scoped storage.
 *
 * The `id` is required and must be unique across all `chat.local()` calls in
 * your project. It's used to serialize values into subtask metadata so that
 * `ai.toolExecute()` (or legacy `ai.tool()`) subtasks can auto-hydrate parent locals (read-only).
 *
 * @example
 * ```ts
 * import { chat } from "@trigger.dev/sdk/ai";
 *
 * const userPrefs = chat.local<{ theme: string; language: string }>({ id: "userPrefs" });
 * const gameState = chat.local<{ score: number; streak: number }>({ id: "gameState" });
 *
 * export const myChat = chat.agent({
 *   id: "my-chat",
 *   onBoot: async ({ clientData }) => {
 *     const prefs = await db.prefs.findUnique({ where: { userId: clientData.userId } });
 *     userPrefs.init(prefs ?? { theme: "dark", language: "en" });
 *     gameState.init({ score: 0, streak: 0 });
 *   },
 *   onTurnComplete: async ({ chatId }) => {
 *     if (gameState.hasChanged()) {
 *       await db.save({ where: { chatId }, data: gameState.get() });
 *     }
 *   },
 *   run: async ({ messages }) => {
 *     gameState.score++;
 *     return streamText({
 *       system: `User prefers ${userPrefs.theme} theme. Score: ${gameState.score}`,
 *       messages,
 *     });
 *   },
 * });
 * ```
 */
function chatLocal<T extends Record<string, unknown>>(options: { id: string }): ChatLocal<T> {
  const id = `chat.local.${options.id}`;
  const localKey = locals.create<T>(id);
  const dirtyKey = locals.create<boolean>(`${id}.dirty`);

  chatLocalRegistry.add({ key: localKey, id });

  const target = {} as any;
  target[CHAT_LOCAL_KEY] = localKey;
  target[CHAT_LOCAL_DIRTY_KEY] = dirtyKey;

  return new Proxy(target, {
    get(_target, prop, _receiver) {
      // Internal Symbol properties
      if (prop === CHAT_LOCAL_KEY) return _target[CHAT_LOCAL_KEY];
      if (prop === CHAT_LOCAL_DIRTY_KEY) return _target[CHAT_LOCAL_DIRTY_KEY];

      // Instance methods
      if (prop === "init") {
        return (value: T) => {
          locals.set(localKey, value);
          locals.set(dirtyKey, false);
        };
      }
      if (prop === "hasChanged") {
        return () => {
          const dirty = locals.get(dirtyKey) ?? false;
          locals.set(dirtyKey, false);
          return dirty;
        };
      }
      if (prop === "get") {
        return () => {
          let current = locals.get(localKey);
          if (current === undefined) {
            hydrateLocalsFromMetadata();
            current = locals.get(localKey);
          }
          if (current === undefined) {
            throw new Error(
              "local.get() called before initialization. Call local.init() in onBoot (recommended — fires on every fresh worker including continuation runs) or run() first."
            );
          }
          return { ...current };
        };
      }
      // toJSON for serialization (JSON.stringify(local))
      if (prop === "toJSON") {
        return () => {
          let current = locals.get(localKey);
          if (current === undefined) {
            hydrateLocalsFromMetadata();
            current = locals.get(localKey);
          }
          return current ? { ...current } : undefined;
        };
      }

      let current = locals.get(localKey);
      if (current === undefined) {
        // Auto-hydrate from parent metadata in subtask context
        hydrateLocalsFromMetadata();
        current = locals.get(localKey);
      }
      if (current === undefined) return undefined;
      return (current as any)[prop];
    },

    set(_target, prop, value) {
      // Don't allow setting internal Symbols
      if (typeof prop === "symbol") return false;

      const current = locals.get(localKey);
      if (current === undefined) {
        throw new Error(
          "chat.local can only be modified after initialization. " +
            "Call local.init() in onBoot (recommended — fires on every fresh worker including continuation runs) or run() first. " +
            "If you previously initialized in onChatStart, move it to onBoot — onChatStart only fires on the chat's very first message and will not run on a continuation."
        );
      }
      locals.set(localKey, { ...current, [prop]: value });
      locals.set(dirtyKey, true);
      return true;
    },

    has(_target, prop) {
      if (typeof prop === "symbol") return prop in _target;
      let current = locals.get(localKey);
      if (current === undefined) {
        hydrateLocalsFromMetadata();
        current = locals.get(localKey);
      }
      return current !== undefined && prop in current;
    },

    ownKeys() {
      let current = locals.get(localKey);
      if (current === undefined) {
        hydrateLocalsFromMetadata();
        current = locals.get(localKey);
      }
      return current ? Reflect.ownKeys(current) : [];
    },

    getOwnPropertyDescriptor(_target, prop) {
      if (typeof prop === "symbol") return undefined;
      let current = locals.get(localKey);
      if (current === undefined) {
        hydrateLocalsFromMetadata();
        current = locals.get(localKey);
      }
      if (current === undefined || !(prop in current)) return undefined;
      return {
        configurable: true,
        enumerable: true,
        writable: true,
        value: (current as any)[prop],
      };
    },
  }) as ChatLocal<T>;
}

/**
 * Extracts the client data (metadata) type from a chat task.
 * Use this to type the `metadata` option on the transport.
 *
 * @example
 * ```ts
 * import type { InferChatClientData } from "@trigger.dev/sdk/ai";
 * import type { myChat } from "@/trigger/chat";
 *
 * type MyClientData = InferChatClientData<typeof myChat>;
 * // { model?: string; userId: string }
 * ```
 */
// `InferChatClientData` and `InferChatUIMessage` live in `./ai-shared.ts`
// so the chat React hooks can import them without dragging `ai.ts` into
// the browser graph. Re-exported here so `@trigger.dev/sdk/ai` consumers
// still see them.

/**
 * Options for {@link createChatStartSessionAction}.
 */
/**
 * Discriminator for per-endpoint `baseURL` / `fetch` callbacks on
 * `createChatStartSessionAction`.
 *
 * - `"sessions"` — `POST /api/v1/sessions` (session create + first run trigger).
 * - `"auth"` — `POST /api/v1/auth/public-tokens` (only fired when
 *   `tokenTTL` is set; otherwise the publicAccessToken from session create
 *   is reused as-is).
 */
export type ChatStartSessionEndpoint = "sessions" | "auth";

export type ChatStartSessionEndpointContext = {
  endpoint: ChatStartSessionEndpoint;
  chatId: string;
};

export type ChatStartSessionBaseURLResolver = (ctx: ChatStartSessionEndpointContext) => string;

export type ChatStartSessionFetchOverride = (
  url: string,
  init: RequestInit,
  ctx: ChatStartSessionEndpointContext
) => Promise<Response>;

export type CreateChatStartSessionActionOptions = {
  /** TTL for the session-scoped public access token. @default "1h" */
  tokenTTL?: string | number | Date;
  /**
   * Default trigger config used when starting a new session for a chat.
   * Per-call `params.triggerConfig` shallow-merges on top.
   */
  triggerConfig?: Partial<SessionTriggerConfigInput>;
  /**
   * Override the Trigger.dev API base URL. String applies to both
   * `/api/v1/sessions` and `/api/v1/auth/public-tokens`; function picks per
   * endpoint. When unset, falls back to `apiClientManager.baseURL`
   * (typically the `TRIGGER_API_URL` env var). Set this to route session
   * create through a trusted edge proxy that injects server-side signal
   * into `basePayload.metadata` before forwarding upstream.
   */
  baseURL?: string | ChatStartSessionBaseURLResolver;
  /**
   * Per-request fetch override. Receives the resolved URL, RequestInit,
   * and endpoint context. Use for header injection, proxy routing, or
   * custom retry. Applies to both session-create and JWT-claims POSTs.
   */
  fetch?: ChatStartSessionFetchOverride;
  /**
   * API client config (baseURL / accessToken) to scope this action to a specific
   * environment without changing global `configure({ accessToken })` settings. The
   * returned action runs under this config.
   */
  apiClient?: ApiClientConfiguration;
};

/**
 * Params for the function returned by {@link createChatStartSessionAction}.
 */
export type ChatStartSessionParams<TChat extends AnyTask = AnyTask> = {
  /** Conversation id (mapped to the Session's `externalId`). */
  chatId: string;
  /**
   * Typed client data — folded into the first run's `payload.metadata` so
   * `onPreload`, `onChatStart`, etc. see the same `clientData` shape on the
   * first turn as subsequent turns get via the transport's `clientData`
   * option. Typed via the agent's `clientDataSchema` when the action is
   * parameterised with `createStartSessionAction<typeof myChat>(...)`.
   */
  clientData?: InferChatClientData<TChat>;
  /**
   * Per-call trigger config. Shallow-merged over the action's default
   * `triggerConfig`. `basePayload` is the customer's wire payload (for
   * `chat.agent`: anything beyond `chatId`/`messages`/`trigger`/`metadata`,
   * which the runtime injects automatically).
   */
  triggerConfig?: Partial<SessionTriggerConfigInput>;
  /**
   * Opaque session-level metadata stored on the Session row. Separate from
   * the per-turn `clientData` above. Use this when you want to attach
   * server-side metadata that doesn't go through the agent's `clientDataSchema`.
   */
  metadata?: Record<string, unknown>;
  /**
   * Up to 10 tags on the Session row, for filtering sessions in the dashboard.
   * Run tags go in `triggerConfig.tags`.
   */
  tags?: string[];
};

/**
 * Result from {@link createChatStartSessionAction}'s returned function.
 */
export type ChatStartSessionResult = {
  /**
   * Session-scoped public access token (`read:sessions:{chatId} +
   * write:sessions:{chatId}`). Pass this to the browser; the transport
   * uses it to call `.in/append`, `.out`, `end-and-continue`.
   */
  publicAccessToken: string;
  /** Friendly id of the run triggered alongside session create. */
  runId: string;
  /** Session friendlyId — informational. */
  sessionId: string;
  /**
   * The session's run is parked waiting for its deployment. Messages sent meanwhile are durable
   * and delivered once it lands; surface this so the wait reads as a deploy in progress.
   */
  pendingVersion?: boolean;
};

/**
 * Creates a server-side helper that starts (or resumes) a Session for a
 * given chatId — atomically creating the row, triggering the first run,
 * and returning a session-scoped PAT for the browser to use.
 *
 * Wrap in a Next.js server action (or any server-side handler) so the
 * customer's secret key never crosses to the browser.
 *
 * Parameterise the action with `<typeof yourChatAgent>` to type the
 * `clientData` field against your agent's `clientDataSchema`.
 *
 * @example
 * ```ts
 * // actions.ts
 * "use server";
 * import { chat } from "@trigger.dev/sdk/ai";
 * import type { myChat } from "@/trigger/chat";
 *
 * export const startChatSession = chat.createStartSessionAction<typeof myChat>(
 *   "my-chat",
 *   { triggerConfig: { machine: "small-1x" } }
 * );
 * ```
 *
 * Then in the browser, threading the typed `clientData` from the transport:
 * ```tsx
 * const transport = useTriggerChatTransport<typeof myChat>({
 *   task: "my-chat",
 *   accessToken: ({ chatId }) => mintChatAccessToken(chatId),
 *   startSession: ({ chatId, clientData }) =>
 *     startChatSession({ chatId, clientData }),
 * });
 * ```
 */
function createChatStartSessionAction<TChat extends AnyTask = AnyTask>(
  taskId: string,
  options?: CreateChatStartSessionActionOptions
): (params: ChatStartSessionParams<TChat>) => Promise<ChatStartSessionResult> {
  return async (params: ChatStartSessionParams<TChat>): Promise<ChatStartSessionResult> => {
    if (!params.chatId) {
      throw new Error(
        "chat.createStartSessionAction: params.chatId is required — used as the session externalId."
      );
    }

    // Scope the action to `apiClient`'s env: re-enter without it so the body
    // runs once, under that config (read via apiClientManager.accessToken/.baseURL).
    if (options?.apiClient) {
      const { apiClient, ...rest } = options;
      return apiClientManager.runWithConfig(apiClient, () =>
        createChatStartSessionAction<TChat>(taskId, rest)(params)
      );
    }

    // The first run boots before the user's first message lands on
    // `.in/append`, so it sees an empty `messages` array and `trigger:
    // "preload"`. This matches the pre-Sessions preload semantics:
    // `onPreload` fires, the runtime opens its `.in` subscription, the
    // first user message arrives moments later via `.in/append`.
    //
    // `clientData` is folded into `basePayload.metadata` so the agent's
    // `clientDataSchema` validates on the very first turn against the same
    // shape per-turn `metadata` carries via the transport.
    // Auto-tag every chat.agent run with `chat:{chatId}` so the dashboard /
    // run-list filter by chat works without the customer having to wire it
    // up. Mirrors the browser-mediated `TriggerChatTransport.doStart` path.
    // IDs too long to fit within the tag length limit get no automatic tag.
    const tags = chatRunTags(
      params.chatId,
      params.triggerConfig?.tags ?? options?.triggerConfig?.tags
    );

    const clientDataMetadata =
      params.clientData !== undefined ? { metadata: params.clientData } : {};
    const maxAttempts = params.triggerConfig?.maxAttempts ?? options?.triggerConfig?.maxAttempts;
    const maxDuration = params.triggerConfig?.maxDuration ?? options?.triggerConfig?.maxDuration;
    const concurrency =
      params.triggerConfig?.concurrency !== undefined
        ? params.triggerConfig.concurrency
        : options?.triggerConfig?.concurrency;
    const concurrencyKey =
      params.triggerConfig?.concurrencyKey ?? options?.triggerConfig?.concurrencyKey;
    const idleTimeoutInSeconds =
      params.triggerConfig?.idleTimeoutInSeconds ?? options?.triggerConfig?.idleTimeoutInSeconds;

    // Only `undefined` means "not supplied": a per-call `null` (opt out) has to beat a pinning
    // action default, which neither truthiness nor `??` would allow.
    const externalDeploymentId =
      params.triggerConfig?.externalDeploymentId !== undefined
        ? params.triggerConfig.externalDeploymentId
        : options?.triggerConfig?.externalDeploymentId;

    const triggerConfig: SessionTriggerConfigInput = {
      basePayload: {
        messages: [],
        trigger: "preload",
        ...(options?.triggerConfig?.basePayload ?? {}),
        ...(params.triggerConfig?.basePayload ?? {}),
        ...clientDataMetadata,
        chatId: params.chatId,
      },
      ...(options?.triggerConfig?.machine || params.triggerConfig?.machine
        ? { machine: params.triggerConfig?.machine ?? options?.triggerConfig?.machine }
        : {}),
      ...(options?.triggerConfig?.queue || params.triggerConfig?.queue
        ? { queue: params.triggerConfig?.queue ?? options?.triggerConfig?.queue }
        : {}),
      ...(concurrency !== undefined ? triggerConcurrencyBody(concurrency) : {}),
      ...(concurrencyKey !== undefined ? { concurrencyKey } : {}),
      tags,
      ...(maxAttempts !== undefined ? { maxAttempts } : {}),
      ...(maxDuration !== undefined ? { maxDuration } : {}),
      ...(options?.triggerConfig?.region || params.triggerConfig?.region
        ? { region: params.triggerConfig?.region ?? options?.triggerConfig?.region }
        : {}),
      ...(options?.triggerConfig?.lockToVersion || params.triggerConfig?.lockToVersion
        ? {
            lockToVersion:
              params.triggerConfig?.lockToVersion ?? options?.triggerConfig?.lockToVersion,
          }
        : {}),
      ...(params.triggerConfig?.ttl !== undefined || options?.triggerConfig?.ttl !== undefined
        ? { ttl: params.triggerConfig?.ttl ?? options?.triggerConfig?.ttl }
        : {}),
      ...(externalDeploymentId !== undefined ? { externalDeploymentId } : {}),
      ...(idleTimeoutInSeconds !== undefined ? { idleTimeoutInSeconds } : {}),
    };

    const startBody = {
      type: "chat.agent" as const,
      externalId: params.chatId,
      taskIdentifier: taskId,
      triggerConfig,
      metadata: params.metadata,
      ...(params.tags !== undefined ? { tags: params.tags } : {}),
    };

    const baseURLOption = options?.baseURL;
    const fetchOverride = options?.fetch;
    const hasOverride = baseURLOption !== undefined || fetchOverride !== undefined;

    const created: {
      id: string;
      runId: string;
      publicAccessToken: string;
      pendingVersion?: boolean;
    } = hasOverride
      ? await callSessionsCreateWithOverride({
          chatId: params.chatId,
          body: startBody,
          baseURLOption,
          fetchOverride,
        })
      : await sessions.start(startBody);

    // Session create returns a session PAT directly when called with a
    // start token, but when the SDK call goes via the secret key we still
    // need to mint our own (the server returns a PAT regardless, but
    // re-minting here lets the customer override `tokenTTL`).
    const publicAccessToken =
      options?.tokenTTL !== undefined
        ? hasOverride
          ? await mintPublicTokenWithOverride({
              chatId: params.chatId,
              expirationTime: options.tokenTTL,
              baseURLOption,
              fetchOverride,
            })
          : await auth.createPublicToken({
              scopes: {
                read: { sessions: params.chatId },
                write: { sessions: params.chatId },
              },
              expirationTime: options.tokenTTL,
            })
        : created.publicAccessToken;

    return {
      publicAccessToken,
      runId: created.runId,
      sessionId: created.id,
      ...(created.pendingVersion ? { pendingVersion: true } : {}),
    };
  };
}

function resolveChatStartBaseURL(
  endpoint: ChatStartSessionEndpoint,
  chatId: string,
  option: string | ChatStartSessionBaseURLResolver | undefined
): string {
  const fallback = apiClientManager.baseURL ?? DEFAULT_BASE_URL;
  const raw = typeof option === "function" ? option({ endpoint, chatId }) : (option ?? fallback);
  return raw.replace(/\/$/, "");
}

function overrideRequestHeaders(authHeaders: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...authHeaders,
    "x-trigger-source": "sdk",
  };
  // Forward the preview-branch hint so override-mode requests land on the
  // same env the standard ApiClient path would have routed to. Mirrors
  // ApiClient.#getHeaders. Read from TRIGGER_PREVIEW_BRANCH /
  // VERCEL_GIT_COMMIT_REF via apiClientManager.branchName.
  if (apiClientManager.branchName) {
    headers["x-trigger-branch"] = apiClientManager.branchName;
  }
  return headers;
}

async function callSessionsCreateWithOverride(args: {
  chatId: string;
  body: {
    type: "chat.agent";
    externalId: string;
    taskIdentifier: string;
    triggerConfig: SessionTriggerConfigInput;
    metadata?: Record<string, unknown>;
  };
  baseURLOption: string | ChatStartSessionBaseURLResolver | undefined;
  fetchOverride: ChatStartSessionFetchOverride | undefined;
}): Promise<{
  id: string;
  runId: string;
  publicAccessToken: string;
  pendingVersion?: boolean;
}> {
  const apiClient = apiClientManager.client;
  if (!apiClient) {
    throw new Error(
      "chat.createStartSessionAction: no API access token configured. Call configure({ accessToken }) or pass apiClient: { accessToken } to createStartSessionAction before invoking the action."
    );
  }
  const authHeaders = apiClient.getAuthenticationHeaders("createSession");
  const ctx: ChatStartSessionEndpointContext = { endpoint: "sessions", chatId: args.chatId };
  const url = `${resolveChatStartBaseURL("sessions", args.chatId, args.baseURLOption)}/api/v1/sessions`;
  const init: RequestInit = {
    method: "POST",
    headers: overrideRequestHeaders(authHeaders),
    // This path bypasses `sessions.start`, so it resolves the pin itself.
    body: JSON.stringify(withResolvedExternalDeploymentId(args.body)),
  };
  const response = args.fetchOverride
    ? await args.fetchOverride(url, init, ctx)
    : await fetch(url, init);
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`sessions.start failed: ${response.status} ${text}`);
  }
  const json = (await response.json()) as {
    id: string;
    runId: string;
    publicAccessToken: string;
    pendingVersion?: boolean;
  };
  return json;
}

async function mintPublicTokenWithOverride(args: {
  chatId: string;
  expirationTime: string | number | Date;
  baseURLOption: string | ChatStartSessionBaseURLResolver | undefined;
  fetchOverride: ChatStartSessionFetchOverride | undefined;
}): Promise<string> {
  const apiClient = apiClientManager.client;
  if (!apiClient) {
    throw new Error(
      "chat.createStartSessionAction: no API access token configured for public-token minting. Call configure({ accessToken }) or pass apiClient: { accessToken } to createStartSessionAction."
    );
  }
  const authHeaders = apiClient.getAuthenticationHeaders("createPublicToken");
  const ctx: ChatStartSessionEndpointContext = { endpoint: "auth", chatId: args.chatId };
  const scopes = [`read:sessions:${args.chatId}`, `write:sessions:${args.chatId}`];
  const baseURL = resolveChatStartBaseURL("auth", args.chatId, args.baseURLOption);
  const url = `${baseURL}/api/v1/auth/public-tokens`;
  const init: RequestInit = {
    method: "POST",
    headers: overrideRequestHeaders(authHeaders),
    body: JSON.stringify({
      scopes,
      expirationTime:
        args.expirationTime instanceof Date
          ? Math.floor(args.expirationTime.getTime() / 1000)
          : args.expirationTime,
    }),
  };
  const response = args.fetchOverride
    ? await args.fetchOverride(url, init, ctx)
    : await fetch(url, init);
  if (!response.ok) {
    const accessToken = authHeaders.Authorization.slice("Bearer ".length);
    if (canFallbackToLocalPublicToken(accessToken, scopes, response.status)) {
      await response.arrayBuffer();
      const claimsURL = `${baseURL}/api/v1/auth/jwt/claims`;
      const claimsInit: RequestInit = {
        method: "POST",
        headers: overrideRequestHeaders(authHeaders),
      };
      const claimsResponse = args.fetchOverride
        ? await args.fetchOverride(claimsURL, claimsInit, ctx)
        : await fetch(claimsURL, claimsInit);
      if (!claimsResponse.ok) {
        const text = await claimsResponse.text().catch(() => "");
        throw new Error(`auth.generateJWTClaims failed: ${claimsResponse.status} ${text}`);
      }
      const claims = (await claimsResponse.json()) as Record<string, unknown>;
      return generateJWT({
        secretKey: accessToken,
        payload: { ...claims, scopes },
        expirationTime: args.expirationTime,
      });
    }
    if (response.status === 404) {
      throw new Error(
        "The server does not support public-token minting for this credential. Upgrade your self-hosted server."
      );
    }
    const text = await response.text().catch(() => "");
    throw new Error(`auth.createPublicToken failed: ${response.status} ${text}`);
  }
  const responseBody = (await response.json()) as Record<string, unknown>;
  if (typeof responseBody.token !== "string") {
    throw new Error("auth.createPublicToken failed: server response did not include a token");
  }
  return responseBody.token;
}

export type CreateChatLoadTranscriptActionOptions = {
  /**
   * Scope the action to a specific API client configuration (secret key,
   * base URL) instead of the process-wide one. The default storage reads
   * through this client.
   */
  apiClient?: ApiClientConfiguration;
  /** Page size when the caller passes none. */
  limit?: number;
};

export type ChatLoadTranscriptParams<TClientData = unknown> = {
  chatId: string;
  clientData?: TClientData;
  limit?: number;
  before?: string;
};

/**
 * Creates a server-side helper that reads a conversation from a transcript
 * storage, for rendering history before the chat connects. Works the same
 * for every storage, the platform default included, so the browser never
 * reads a store directly and the secret key stays on the server.
 *
 * Wrap it in a Next.js server action (or any server-side handler), scope it
 * to the authenticated user through `clientData`, and pass the result to
 * `useLoadTranscript` in the browser.
 *
 * @example
 * ```ts
 * // actions.ts
 * "use server";
 * import { chat, defaultStorage } from "@trigger.dev/sdk/ai";
 *
 * export const loadTranscript = chat.createLoadTranscriptAction(defaultStorage, { limit: 50 });
 * ```
 */
function createChatLoadTranscriptAction<TClientData = unknown>(
  storage: TranscriptStorage<TClientData>,
  options?: CreateChatLoadTranscriptActionOptions
): (params: ChatLoadTranscriptParams<TClientData>) => Promise<TranscriptLoadResult> {
  return async (params) => {
    if (!params.chatId) {
      throw new Error("chat.createLoadTranscriptAction: params.chatId is required.");
    }
    if (options?.apiClient) {
      const { apiClient, ...rest } = options;
      return apiClientManager.runWithConfig(apiClient, () =>
        createChatLoadTranscriptAction(storage, rest)(params)
      );
    }
    const limit = params.limit ?? options?.limit;
    return storage.load(
      { chatId: params.chatId, clientData: params.clientData as TClientData },
      {
        ...(limit !== undefined ? { limit } : {}),
        ...(params.before !== undefined ? { before: params.before } : {}),
      }
    );
  };
}

export const chat = {
  /** Create a chat agent. See {@link chatAgent}. */
  agent: chatAgent,
  /** Declare an inbound webhook event an agent claims via `chat.agent({ events })`. See {@link chatEvent}. */
  event: chatEvent,
  /** Chat frontend connectors (Slack, etc.) an agent claims via `chat.agent({ channels })`. */
  channels: chatChannels,
  /** Create a custom agent with manual lifecycle control. See {@link chatCustomAgent}. */
  customAgent: chatCustomAgent,
  /** Create a chat task with a fixed {@link UIMessage} subtype and optional default stream options. See {@link withUIMessage}. */
  withUIMessage,
  /** Create a chat task with a fixed client data schema. See {@link withClientData}. */
  withClientData,
  /** Create a server-side helper for starting (or resuming) a Session for a chatId. See {@link createChatStartSessionAction}. */
  createStartSessionAction: createChatStartSessionAction,
  /** Returns a server-side helper that reads a conversation from a transcript storage. */
  createLoadTranscriptAction: createChatLoadTranscriptAction,
  /** Pipe a stream to the chat transport. See {@link pipeChat}. */
  pipe: pipeChat,
  /** Return from `onAction` to run a turn on the edited history. See {@link chatTurn}. */
  turn: chatTurn,
  /** Create a per-run typed local. See {@link chatLocal}. */
  local: chatLocal,
  /** Create a public access token for a chat task. See {@link createChatAccessToken}. */
  createAccessToken: createChatAccessToken,
  /** Mint a read-only token to WATCH a session by externalId (cross-surface). See {@link createChatWatchToken}. */
  createWatchToken: createChatWatchToken,
  /** Override the turn timeout at runtime (duration string). See {@link setTurnTimeout}. */
  setTurnTimeout,
  /** Override the turn timeout at runtime (seconds). See {@link setTurnTimeoutInSeconds}. */
  setTurnTimeoutInSeconds,
  /** Override the idle timeout at runtime. See {@link setIdleTimeoutInSeconds}. */
  setIdleTimeoutInSeconds,
  /** Override toUIMessageStream() options for the current turn. See {@link setUIMessageStreamOptions}. */
  setUIMessageStreamOptions,
  /** Check if the current turn was stopped by the user. See {@link isStopped}. */
  isStopped,
  /** The current turn's channel surface (reactions plus connector helpers), also from inside a tool. See {@link getChannelSurface}. */
  surface: getChannelSurface,
  /** Request that the run exits after the current turn so the next message starts on the latest version. See {@link requestUpgrade}. */
  requestUpgrade,
  /** Hand the running turn over to a newer version at this step boundary, from your own `prepareStep`. See {@link handOverAtStep}. */
  handOverAtStep,
  /** Hand off a custom agent Session to a fresh run. See {@link endAndContinue}. */
  endAndContinue,
  /** Exit the run after the current turn completes, without any upgrade signal. See {@link endRun}. */
  endRun,
  /** End the conversation permanently: close the session and exit the run. See {@link close}. */
  close,
  /** Clean up aborted parts from a UIMessage. See {@link cleanupAbortedParts}. */
  cleanupAbortedParts,
  /** Register background work that runs in parallel with streaming. See {@link chatDefer}. */
  defer: chatDefer,
  deferBeforeOutput: chatDeferBeforeOutput,
  /** Queue model messages for injection at the next `prepareStep` boundary. See {@link injectBackgroundContext}. */
  inject: injectBackgroundContext,
  /** Typed chat output stream for writing custom chunks or piping from subtasks. */
  stream: chatStream,
  /** Write data parts that persist to the response message. See {@link chatResponse}. */
  response: chatResponse,
  /** Stream a sub-agent's reply through a parent tool call. See {@link forwardSubAgent}. */
  forwardSubAgent,
  /** Pre-built input stream for receiving messages from the transport. */
  messages: messagesInput,
  /** The current chat.agent run's Session handle. See {@link SessionHandle}. */
  session: getChatSession,
  /**
   * Open a named side channel on the current chat.agent run's Session: a
   * durable, cross-run `.in`/`.out` pair addressed by `name`, separate from the
   * chat transcript. Writing its `.in` does not wake a run. Shortcut for
   * `chat.session().channel(name)`.
   */
  channel: <C extends AnySessionChannel = AnySessionChannel>(
    channel: SessionChannelName<C> | C
  ): SessionChannelHandleFor<C> => getChatSession().channel<C>(channel),
  /** Create a managed stop signal wired to the stop input stream. See {@link createStopSignal}. */
  createStopSignal,
  /** Signal the frontend that the current turn is complete. See {@link chatWriteTurnComplete}. */
  writeTurnComplete: chatWriteTurnComplete,
  /** Pipe a stream and capture the response message. See {@link pipeChatAndCapture}. */
  pipeAndCapture: pipeChatAndCapture,
  /** Message accumulator class for raw task chat. See {@link ChatMessageAccumulator}. */
  MessageAccumulator: ChatMessageAccumulator,
  /** Create a chat session (async iterator). See {@link createChatSession}. */
  createSession: createChatSession,
  /**
   * Wait for a `chat.headStart` handover signal inside a `chat.customAgent`
   * loop (turn 0). See {@link waitForHandover}. For most loops prefer the
   * `chat.MessageAccumulator.consumeHandover()` convenience, which also seeds
   * `payload.headStartMessages` and applies the partial.
   */
  waitForHandover,
  /**
   * Write the approval requests of a held Head Start step. See {@link writeHandoverApprovals}.
   * `consumeHandover({ tools })` and `chat.createSession({ tools })` call it for you.
   */
  writeHandoverApprovals,
  /**
   * Store and retrieve a resolved prompt for the current run.
   *
   * - `chat.prompt.set(resolved)` — store a `ResolvedPrompt` or plain string
   * - `chat.prompt.set(resolved, { providerOptions })` — also attach provider
   *   options to the system block so a provider can cache it (e.g. Anthropic
   *   prompt caching). See the prompt-caching guide.
   * - `chat.prompt()` — read the stored prompt (throws if not set)
   */
  prompt: Object.assign(getChatPrompt, { set: setChatPrompt }),
  /**
   * Store and retrieve resolved agent skills for the current run.
   *
   * - `chat.skills.set([...])` — store an array of `ResolvedSkill`s
   * - `chat.skills()` — read the stored skills (returns undefined if none)
   *
   * Skills set here are automatically injected into `streamText` by
   * `chat.toStreamTextOptions()`: skill descriptions land in the system
   * prompt and `loadSkill` / `readFile` / `bash` tools are added to the
   * tool set.
   */
  skills: Object.assign(getChatSkills, { set: setChatSkills }),
  /**
   * Returns an options object ready to spread into `streamText()`.
   * Reads the stored prompt and returns `{ system, experimental_telemetry, ...config }`.
   * With no stored prompt it still returns `experimental_telemetry` (on), so the model call is
   * traced.
   */
  toStreamTextOptions,
  /**
   * Replace the accumulated conversation messages for compaction.
   * Call from `onTurnStart` or `onTurnComplete`. Takes `UIMessage[]` and
   * converts to `ModelMessage[]` internally.
   */
  setMessages: setChatMessages,
  /**
   * Imperative API for modifying the accumulated message history.
   * Supports rollback, remove, replace, slice, and full replacement.
   * Can be called from any hook or `run()`.
   */
  history: chatHistory,
  /** Check if it's safe to compact messages (no in-flight tool calls). */
  isCompactionSafe,
  /** Returns a `prepareStep` function that handles context compaction automatically. */
  compactionStep: chatCompactionStep,
  /** Low-level compaction for use inside a custom `prepareStep`. */
  compact: chatCompact,
  /** Read the current compaction state (summary + base message count). */
  getCompactionState,
  /**
   * The friendlyId (`session_*`) of the backing Session for the current chat.agent run.
   * Useful for persisting alongside `runId` so reloads can resume the same session.
   * Throws if called outside a chat.agent `run()` or hook.
   */
  get sessionId(): string {
    return getChatSession().id;
  },
};

/**
 * The `.in` seq of the record a turn's message arrived in, keyed by the payload
 * object the turn loop dispatches. Weakly held, so it frees with the payload.
 * Absent for a turn started from the run's start payload.
 */
const chatPayloadInSeq = new WeakMap<object, number>();

/**
 * A message payload was handed to the run to answer: remember its `.in` seq and
 * arm the turn's marker, so every agent that reads its messages through
 * `chat.messages` (`chat.agent`, `chat.customAgent`, `chat.createSession`)
 * marks its turns, not only `chat.agent`'s own loop.
 */
function chatPayloadArrived(payload: object, seqNum: number): void {
  chatPayloadInSeq.set(payload, seqNum);
  armTurnStartMarker(payload);
}

/**
 * Marks the start of a turn on `.out` with the `.in` seq of the message it
 * answers (nothing when it answers none), so a reader that streams `.out` live
 * can tell this turn's records from another message's without waiting for the
 * boundary. A separate control record rather than a header on the turn's first
 * record: a turn writes through several independent writers (the model stream,
 * data parts, the managed response), none of which is ordered against another,
 * so there is no single "first record" to carry it. One extra append per turn,
 * written lazily, by the turn's first `.out` write (after its `.out` gate) or
 * its boundary, so it precedes everything else the turn writes and adds no
 * wait of its own to a turn whose start work is still running. A failed write is logged
 * and swallowed: readers fall back to the boundary, as they do for an agent
 * that doesn't write the marker.
 *
 * @internal
 */
const chatTurnStartKey = locals.create<() => Promise<void>>("chat.turnStartMarker");

/**
 * Starts the marker's append as soon as the turn's `.out` gate opens, without
 * making the caller wait. The first write of the turn awaits the same append
 * (`awaitChatOutGate`), so ordering is unchanged and only the wait shrinks.
 */
function warmTurnStartMarker(): void {
  const gate = locals.get(chatOutGateKey);
  const write = locals.get(chatTurnStartKey);
  void (async () => {
    // Wait for the gate's pending work without starting its deadline or failing
    // it open: that budget belongs to the first `.out` write, which keeps
    // waiting as long as it did before the marker existed.
    while (gate && !gate.open && gate.pending.size > 0) {
      const waitingOn = [...gate.pending];
      await Promise.race([Promise.allSettled(waitingOn), gate.opened]);
      for (const settled of waitingOn) gate.pending.delete(settled);
    }
    await write?.();
  })().catch(() => {});
}

/** Arms the current turn's marker: written once, by whichever `.out` write comes first. */
function armTurnStartMarker(payload: object): void {
  let written: Promise<void> | undefined;
  locals.set(chatTurnStartKey, () => (written ??= writeTurnStartChunk(payload)));
}

/**
 * Marks that the messages at `.in` seqs `seqs` were folded into the running
 * turn (see {@link TRIGGER_TURN_MARKER_SUBTYPE.TURN_JOIN}). Awaited, so it lands
 * before the next step's records. Failure is logged and swallowed: a reader then
 * falls back to the turn's boundary.
 *
 * @internal
 */
async function writeTurnJoinChunk(seqs: number[], injectionId?: string): Promise<void> {
  try {
    await locals.get(chatTurnStartKey)?.();
    await getChatSession().out.writeControl(TRIGGER_TURN_MARKER_SUBTYPE.TURN_JOIN, [
      [TURN_START_IN_SEQ_HEADER, seqs.join(",")],
      ...(injectionId !== undefined
        ? ([[TURN_JOIN_INJECTION_ID_HEADER, injectionId]] as Array<[string, string]>)
        : []),
    ]);
  } catch (err) {
    logger.warn("chat.agent: could not write the turn-join marker", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function writeTurnStartChunk(payload: object): Promise<void> {
  const inSeq = chatPayloadInSeq.get(payload);
  try {
    await getChatSession().out.writeControl(
      TRIGGER_TURN_MARKER_SUBTYPE.TURN_START,
      inSeq !== undefined ? [[TURN_START_IN_SEQ_HEADER, String(inSeq)]] : undefined
    );
  } catch (err) {
    logger.warn("chat.agent: could not write the turn-start marker", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Writes a `turn-complete` control record to the chat output stream and,
 * if we have a prior turn-complete's seq_num, appends an S2 `trim` command
 * record back to it — keeping `session.out` bounded to roughly one turn
 * at steady state.
 *
 * The control record's body is empty; `trigger-control: turn-complete`
 * rides on the headers (see `docs/ai-chat/client-protocol.mdx`). SDK
 * transports filter it from the consumer chunk stream and surface it via
 * `onControl` / `onTurnComplete`.
 *
 * Trim is opportunistic and monotonic at S2's layer. A failed trim is
 * logged and swallowed; the next turn will retry against a fresher
 * target seq_num.
 *
 * @internal
 */
async function writeTurnCompleteChunk(_chatId?: string): Promise<StreamWriteResult> {
  locals.set(chatManagedResponseActiveKey, false);
  const response = locals.get(chatManagedResponseKey);
  if (response) await response.close();
  const session = getChatSession();
  // A turn that wrote nothing else still gets its marker, ahead of its boundary.
  await locals.get(chatTurnStartKey)?.();

  // A handover-prepare boot claims the handover kinds so a signal arriving
  // before `waitForHandover` attaches is not drained. Released here rather than
  // only in `waitForHandover`, because a loop that never calls it would
  // otherwise hold the claim for the life of the run and leave a handover
  // record parked at the head of the channel, where it wedges
  // `chat.messages.next()`. Every surface reaches a turn boundary through this
  // function, including the managed agent, which does not call the public
  // `chat.writeTurnComplete`. By the time a turn completes the handover window
  // is over either way.
  chatInputRouter().clearRoute(CHAT_ROUTE_HANDOVER);

  // 1. Write the turn-complete control record. The ack's `lastEventId` is
  //    this record's seq_num — that's the trim target for the NEXT turn.
  //
  //    Sibling headers:
  //    - `session-in-event-id` (optional): the committed-consume cursor
  //      on `.in` as of this turn-complete. On next worker boot, the
  //      boot scan reads this back and seeds the `.in` subscription so
  //      already-processed user messages aren't re-delivered.
  const extraHeaders: Array<[string, string]> = [];
  const routerCheckpoint = chatInputRouter().checkpoint();
  const inCursor = routerCheckpoint.resumeFrom;
  if (inCursor !== undefined) {
    extraHeaders.push([SESSION_IN_EVENT_ID_HEADER, String(inCursor)]);
  }
  const consumedCursor = routerCheckpoint.appliedThrough;
  if (consumedCursor !== undefined) {
    extraHeaders.push([SESSION_IN_CONSUMED_ID_HEADER, String(consumedCursor)]);
  }
  // A close decided before this turn ended rides out on turn-complete. Readers
  // terminate their stream on turn-complete, so a standalone record written
  // after it only reaches a reconnect — this header is what a live client sees.
  const pendingClose = locals.get(chatCloseRequestedKey);
  if (pendingClose) {
    extraHeaders.push([SESSION_CLOSED_HEADER, "true"]);
    if (pendingClose.reason) {
      extraHeaders.push([SESSION_CLOSED_REASON_HEADER, pendingClose.reason]);
    }
  }
  const result = await session.out.writeControl(
    TRIGGER_CONTROL_SUBTYPE.TURN_COMPLETE,
    extraHeaders
  );
  const T_N = result.lastEventId ? Number.parseInt(result.lastEventId, 10) : undefined;

  // 2. Trim back to the previous turn-complete, if we have one. Skipping on
  //    first-turn-ever (or first turn post-OOM without a snapshot seed) is
  //    fine — the chain catches up next turn.
  //
  // Lazily create the slot if a caller reached here without one (a plain
  // `task()` driving `chat.createSession` / `chat.writeTurnComplete`, vs.
  // chatAgent/chatCustomAgent which seed it at boot). The first call then
  // does no trim (nothing before it) and records its seq; later calls trim
  // — so `.out` is bounded for every writeTurnComplete caller, not just the
  // built-in agents.
  let slot = locals.get(lastTurnCompleteSeqNumKey);
  if (!slot) {
    slot = { value: undefined };
    locals.set(lastTurnCompleteSeqNumKey, slot);
  }
  const prev = slot.value;
  if (slot && prev !== undefined) {
    try {
      await session.out.trimTo(prev);
    } catch (err) {
      logger.warn("chat.agent: trim failed; will retry next turn", {
        error: err instanceof Error ? err.message : String(err),
        prev,
      });
    }
  }

  // 3. Advance the slot so the next turn-complete trims back to this one.
  if (slot && T_N !== undefined && Number.isFinite(T_N)) {
    slot.value = T_N;
  }

  return result;
}

/**
 * Hand off the session to a fresh run on the latest version and emit a
 * telemetry chunk on `.out` so the transport can hide it from the
 * consumer.
 *
 * Server-side flow (in `POST /sessions/:id/end-and-continue`):
 *   1. Trigger a new run with the session's `triggerConfig`
 *   2. Atomically swap `Session.currentRunId` to the new run's id
 *      (via optimistic claim keyed on the calling run's id)
 *   3. Return the new runId
 *
 * The transport keeps its `.out` SSE open across the swap — v1's last
 * chunks land, v2's new chunks land on the same stream (S2 keys on
 * the session, not the run). The transport filters
 * `trigger:upgrade-required` for cleanliness; consumers see no gap.
 *
 * If the swap fails (no current run, no env auth, etc.) we still emit
 * the chunk and exit. The next `.in/append` will trigger a new run via
 * the probe path; it just won't be quite as seamless.
 *
 * @internal
 */
/**
 * Persists an upgrade requested after the turn has already run.
 *
 * The pre-turn sites reach {@link performEndAndContinue} through
 * {@link writeUpgradeRequiredChunk}, which is what clears (or re-points) the
 * session's stored `externalDeploymentId`. The post-turn exits had no such path,
 * so a `chat.requestUpgrade()` from `run()` or `chat.defer()` left the pin intact
 * and every continuation re-pinned to the deployment the agent asked to leave.
 *
 * No `upgrade-required` chunk is written here: the turn already produced its
 * answer, so there is nothing for a client to be told about.
 */
async function persistUpgradeHandoff(): Promise<string | undefined> {
  const chatId = locals.get(chatExternalIdKey);
  const callingRunId = locals.get(chatAgentRunContextKey)?.run.id;

  if (!chatId || !callingRunId) {
    return undefined;
  }

  try {
    return await performEndAndContinue({
      reason: "upgrade",
      externalDeploymentId: locals.get(chatUpgradeExternalDeploymentIdKey),
    });
  } catch (error) {
    logger.warn("upgrade handoff failed; session keeps its current version pin", {
      chatId,
      callingRunId,
      error,
    });
    return undefined;
  }
}

async function writeUpgradeRequiredChunk(): Promise<StreamWriteResult> {
  const chatId = locals.get(chatExternalIdKey);
  const callingRunId = locals.get(chatAgentRunContextKey)?.run.id;

  if (chatId && callingRunId) {
    try {
      await performEndAndContinue({
        reason: "upgrade",
        externalDeploymentId: locals.get(chatUpgradeExternalDeploymentIdKey),
      });
    } catch (error) {
      // Non-fatal: the next `.in/append` re-triggers via the probe.
      // Swallow rather than throw so we still emit the chunk + exit.
      logger.warn("end-and-continue failed; falling back to probe-on-append", {
        chatId,
        callingRunId,
        error,
      });
    }
  }

  const session = getChatSession();
  return session.out.writeControl(TRIGGER_CONTROL_SUBTYPE.UPGRADE_REQUIRED);
}

/**
 * Extracts the text content of the last user message from a UIMessage array.
 * Returns undefined if no user message is found.
 * @internal
 */
function extractLastUserMessageText(messages: UIMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.role !== "user") continue;

    // UIMessage uses parts array
    if (msg.parts) {
      const textParts = msg.parts
        .filter((p: any) => p.type === "text" && p.text)
        .map((p: any) => p.text as string);
      if (textParts.length > 0) {
        return textParts.join("\n");
      }
    }

    break;
  }

  return undefined;
}

/**
 * Strips ephemeral OpenAI Responses API `itemId` from a UIMessage's parts.
 *
 * The OpenAI Responses provider attaches `itemId` to message parts via
 * `providerMetadata.openai.itemId`. These IDs are ephemeral — sending them
 * back in a subsequent `streamText` call causes 404s because the provider
 * can't find the referenced item (especially for stopped/partial responses).
 *
 * @internal
 */
function stripProviderMetadata(message: UIMessage): UIMessage {
  if (!message.parts) return message;
  return {
    ...message,
    parts: message.parts.map((part: any) => {
      const openai = part.providerMetadata?.openai;
      if (!openai?.itemId) return part;

      const { itemId, ...restOpenai } = openai;
      const { openai: _, ...restProviders } = part.providerMetadata;
      return {
        ...part,
        providerMetadata: {
          ...restProviders,
          ...(Object.keys(restOpenai).length > 0 ? { openai: restOpenai } : {}),
        },
      };
    }),
  };
}
