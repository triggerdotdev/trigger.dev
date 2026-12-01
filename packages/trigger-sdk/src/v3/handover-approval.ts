import type { ModelMessage, UIMessageChunk } from "ai";

/**
 * Tool approvals on a Head Start first turn.
 *
 * The route hands a step-1 partial to the agent. For every tool call with no result, the route adds
 * a `tool-approval-request` (id `handover-approval-N`) and an `approved: true` response, so the
 * agent's `streamText` runs the calls before step 2. That is right for a tool that never needs
 * approval, and wrong for one that does. The agent decides before any tool runs whether the step
 * needs the user, and when it does it holds the whole step and asks, ending the turn awaiting the
 * answers; the AI SDK runs the approved calls itself on the next turn. Nothing here wraps or calls
 * a tool's `execute`, validates an input, or answers for the AI SDK.
 *
 * - When the route's own step 1 already asked the user (the schema shared with the route declares
 *   `needsApproval`), the partial carries the route's request, with an id of the AI SDK's own and no
 *   response: {@link holdHandoverStep} holds the step on it.
 * - When a tool on `chat.agent({ tools })` declares `needsApproval` as `true` or as any function, the
 *   splice holds a handed-over call to it before `run` ({@link holdHandoverPartial}), whatever the
 *   function would answer: the inputs `run` will pass (a context, other messages) cannot be known
 *   there, and `run` may call `ai`'s own `streamText`, `generateText` or `ToolLoopAgent`, which have
 *   no hook and run an approved call from history without checking `needsApproval` again. It fails
 *   closed, and can over-ask. A `false` or absent `needsApproval` is not held there.
 * - What only the tools `run` passes to the bound `streamText` gate, and the `toolApproval` and
 *   context it passes, are decided at that call ({@link decideHandoverHoldNow}) from the tools,
 *   `toolApproval`, context and messages the turn really uses. A synchronous rule is evaluated; an
 *   asynchronous or throwing one asks.
 *
 * Both work from the partial and the messages alone, so any route version works.
 */

/** The id prefix the route gives the approval requests it synthesizes (`reshapeForHandoverResume`). */
const HANDOVER_APPROVAL_ID_PREFIX = "handover-approval-";

/** Whether an approval id is one the route synthesized, which is no answer from the user. */
export function isRouteSynthesizedApprovalId(id: unknown): id is string {
  return typeof id === "string" && id.startsWith(HANDOVER_APPROVAL_ID_PREFIX);
}

type Part = {
  type?: string;
  toolCallId?: string;
  toolName?: string;
  approvalId?: string;
  approved?: boolean;
  signature?: string;
  inputSchemaInput?: unknown;
  reason?: string;
  isAutomatic?: boolean;
  input?: unknown;
  output?: { type?: string };
};

function partsOf(message: ModelMessage | undefined): Part[] {
  if (!message || typeof message.content === "string" || !Array.isArray(message.content)) return [];
  return message.content as unknown as Part[];
}

/**
 * What the AI SDK needs from a request to accept the user's approval on a later turn, and what its
 * UI message stream puts on an approval (AI SDK 7: the `signature` it checks against
 * `experimental_toolApprovalSecret`, the `inputSchemaInput` it validates the approved input from, the
 * request's reason and whether the AI SDK approved it itself). Named as the UI message names them.
 */
type CarriedApproval = {
  signature?: string;
  inputSchemaInput?: unknown;
  requestReason?: string;
  isAutomatic?: true;
};

/** What a partial says about the approvals of its tool calls. */
export type HandoverApprovals = {
  /** Request ids by tool call. */
  requests: Map<string, string[]>;
  /** Request id to whether the response approved. */
  answers: Map<string, boolean>;
  /** Request id to what the request carries beyond its id, when it carries any. */
  carried: Map<string, CarriedApproval>;
  /** Tool call ids the partial holds a result for: the route ran those calls (a denial is no run). */
  ran: Set<string>;
};

export function readHandoverApprovals(partial: readonly ModelMessage[]): HandoverApprovals {
  const requests = new Map<string, string[]>();
  const answers = new Map<string, boolean>();
  const carried: HandoverApprovals["carried"] = new Map();
  const ran = new Set<string>();
  for (const message of partial) {
    for (const part of partsOf(message)) {
      if (
        message.role === "assistant" &&
        part.type === "tool-approval-request" &&
        part.toolCallId &&
        part.approvalId
      ) {
        const ids = requests.get(part.toolCallId);
        if (ids) ids.push(part.approvalId);
        else requests.set(part.toolCallId, [part.approvalId]);
        const fields: CarriedApproval = {};
        if (typeof part.signature === "string") fields.signature = part.signature;
        if (Object.hasOwn(part, "inputSchemaInput")) {
          fields.inputSchemaInput = part.inputSchemaInput;
        }
        if (typeof part.reason === "string") fields.requestReason = part.reason;
        if (part.isAutomatic === true) fields.isAutomatic = true;
        if (Object.keys(fields).length > 0) carried.set(part.approvalId, fields);
      } else if (
        message.role === "tool" &&
        part.type === "tool-approval-response" &&
        part.approvalId
      ) {
        answers.set(part.approvalId, part.approved === true);
      } else if (
        message.role === "tool" &&
        part.type === "tool-result" &&
        part.toolCallId &&
        part.output?.type !== "execution-denied"
      ) {
        ran.add(part.toolCallId);
      }
    }
  }
  return { requests, answers, carried, ran };
}

/** The id of a request the user has not answered for a call, other than one the route synthesized. */
export function routeAskedRequestId(
  approvals: HandoverApprovals,
  toolCallId: string
): string | undefined {
  return approvals.requests
    .get(toolCallId)
    ?.find((id) => !isRouteSynthesizedApprovalId(id) && !approvals.answers.has(id));
}

/**
 * The UI state of a call's approval in a partial, or none when it has no request, or when the route
 * already ran the call. A call the route ran is saved as it is on a held step with no approval
 * state, like any call the route finished: an approved response with no output is run again by the
 * AI SDK when the user answers the step's other calls from a reloaded message, and the route's
 * result is the model's view of it, which a saved output would have converted a second time.
 */
export function handoverApprovalState(
  approvals: HandoverApprovals,
  toolCallId: string
):
  | { state: "approval-requested"; approval: { id: string } & CarriedApproval }
  | { state: "approval-responded"; approval: { id: string; approved: boolean } & CarriedApproval }
  | undefined {
  const pending = routeAskedRequestId(approvals, toolCallId);
  if (pending) {
    return {
      state: "approval-requested",
      approval: { id: pending, ...approvals.carried.get(pending) },
    };
  }
  const answered = approvals.requests.get(toolCallId)?.find((id) => approvals.answers.has(id));
  if (answered === undefined || approvals.ran.has(toolCallId)) return undefined;
  return {
    state: "approval-responded",
    approval: {
      id: answered,
      approved: approvals.answers.get(answered) === true,
      ...approvals.carried.get(answered),
    },
  };
}

/**
 * What the agent asks the user itself, for the calls of a held step the route did not ask about. The
 * id is not the route's synthesized prefix, so the user's answer is never mistaken for an approval
 * the route gave on the user's behalf.
 */
const HANDOVER_ASKED_ID_PREFIX = "handover-asked-";

/** A request the agent sends to the browser for a call of a held step. */
export type AskedApproval = { toolCallId: string; approvalId: string };

/** A step the agent holds for the user: what to run in its place, and what the browser is asked. */
type HeldStep = {
  partial: ModelMessage[];
  /** The calls the route's own step 1 asked the user about. The route's request for each stands. */
  held: Set<string>;
  /** The calls the agent asks about itself. */
  asked: AskedApproval[];
  /** Whether the step is held at all. When it is not, `partial` is the one that came in. */
  holds: boolean;
};

/**
 * Hold a step the user has to answer for: the route's own step 1 asked about a call, or `ask` says
 * the agent's tools need the user for one.
 *
 * The user answers for every call of that step, so none runs before they do, and the browser (which
 * holds the step's message) sends once they all have: the route asked about its gated calls, and the
 * agent asks about the others (`asked`). Nothing is approved on the user's behalf: the route's
 * synthesized responses are dropped, and its synthesized request for a call it asked about too, since
 * the route's own request stands. The request for each other call keeps its place, under an id the
 * agent owns.
 */
export function holdHandoverStep(partial: ModelMessage[], ask: boolean): HeldStep {
  const approvals = readHandoverApprovals(partial);
  const held = new Set<string>();
  for (const toolCallId of approvals.requests.keys()) {
    if (routeAskedRequestId(approvals, toolCallId)) held.add(toolCallId);
  }
  if (held.size === 0 && !ask) return { partial, held, asked: [], holds: false };

  const asked: AskedApproval[] = [];
  const out: ModelMessage[] = [];
  for (const message of partial) {
    if (typeof message.content === "string" || !Array.isArray(message.content)) {
      out.push(message);
      continue;
    }
    const kept: Part[] = [];
    let changed = false;
    for (const part of message.content as unknown as Part[]) {
      const synthesized = isRouteSynthesizedApprovalId(part.approvalId);
      if (!synthesized) {
        kept.push(part);
      } else if (part.type === "tool-approval-request" && part.toolCallId) {
        changed = true;
        if (held.has(part.toolCallId)) continue;
        const approvalId =
          HANDOVER_ASKED_ID_PREFIX + part.approvalId!.slice(HANDOVER_APPROVAL_ID_PREFIX.length);
        asked.push({ toolCallId: part.toolCallId, approvalId });
        kept.push({ ...part, approvalId });
      } else if (part.type !== "tool-approval-response") {
        kept.push(part);
      } else {
        changed = true;
      }
    }
    if (!changed) out.push(message);
    else if (kept.length > 0) out.push({ ...message, content: kept } as ModelMessage);
  }
  return { partial: out, held, asked, holds: held.size > 0 || asked.length > 0 };
}

/** What the agent's tools say about approval: the `streamText` options the rules read. */
type HandoverRules = {
  tools?: unknown;
  /** AI SDK 7. */
  toolApproval?: unknown;
  toolsContext?: unknown;
  runtimeContext?: unknown;
  /** AI SDK 6's `experimental_context`, which its `needsApproval` receives. */
  experimental_context?: unknown;
};

type PendingCall = { toolCallId: string; toolName: string; input: unknown };

/**
 * The calls the trailing tool message approves on the user's behalf (responses that approved a
 * request whose id the route synthesized), and the messages before the step that made them. The AI
 * SDK only reads the last message for approvals, so nothing else can run this way. Nothing on every
 * other turn, after one message check.
 */
function preApprovedCalls(messages: unknown): { calls: PendingCall[]; before: ModelMessage[] } {
  const none = { calls: [], before: [] };
  if (!Array.isArray(messages) || messages.length === 0) return none;
  const tail = messages[messages.length - 1] as ModelMessage;
  if (tail?.role !== "tool") return none;
  const wanted = new Set<string>();
  // A call whose result is already in the trailing message is skipped by the AI SDK, as it skips an
  // approval that has one: it is not a pending call.
  const resolved = new Set<string>();
  for (const part of partsOf(tail)) {
    if (part.type === "tool-result" && part.toolCallId) resolved.add(part.toolCallId);
  }
  for (const part of partsOf(tail)) {
    if (
      part.type === "tool-approval-response" &&
      part.approved === true &&
      isRouteSynthesizedApprovalId(part.approvalId)
    ) {
      wanted.add(part.approvalId);
    }
  }
  if (wanted.size === 0) return none;
  const calls: PendingCall[] = [];
  let first = messages.length - 1;
  for (let i = messages.length - 2; i >= 0 && wanted.size > 0; i--) {
    const message = messages[i] as ModelMessage;
    if (message?.role !== "assistant") continue;
    const parts = partsOf(message);
    let found = false;
    for (const part of parts) {
      if (
        part.type === "tool-approval-request" &&
        part.approvalId &&
        part.toolCallId &&
        wanted.delete(part.approvalId)
      ) {
        const call = parts.find((p) => p.type === "tool-call" && p.toolCallId === part.toolCallId);
        if (call?.toolName && !resolved.has(part.toolCallId)) {
          calls.push({ toolCallId: part.toolCallId, toolName: call.toolName, input: call.input });
        }
        found = true;
      }
    }
    if (found) first = i;
  }
  return { calls, before: (messages as ModelMessage[]).slice(0, first) };
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/** Marks a rule's answer as handled, so one that rejects after the call asked is not unhandled. */
function settle(value: PromiseLike<unknown>): void {
  Promise.resolve(value).then(undefined, () => {});
}

/** The type of an AI SDK approval status, given as a string or as `{ type }`; none is `not-applicable`. */
function statusType(status: unknown): unknown {
  return status === undefined || status === null
    ? "not-applicable"
    : typeof status === "string"
      ? status
      : (status as { type?: unknown }).type;
}

/** Whether an AI SDK approval status sends the call to the user. A status it does not know asks. */
function statusAsks(status: unknown): boolean {
  switch (statusType(status)) {
    case "user-approval":
      return true;
    // A denial is the AI SDK's to apply when the call runs.
    case "not-applicable":
    case "approved":
    case "denied":
      return false;
    default:
      return true;
  }
}

function own(object: unknown, key: string): unknown {
  if (!object || typeof object !== "object" || !Object.hasOwn(object, key)) return undefined;
  const value = (object as Record<string, unknown>)[key];
  return value === null ? undefined : value;
}

type Rule = (input: unknown, options: Record<string, unknown>) => unknown;

/**
 * Whether the AI SDK would send this call to the user, in the AI SDK's order: the `toolApproval`
 * option (AI SDK 7: a function over every call, else the tool's entry, a status or a function), then
 * the tool's `needsApproval` (a boolean, or a function of the input and the call's context). Asks
 * whenever it cannot be sure: a rule that answers later, throws, returns something it should not, or
 * needs a context it cannot validate here. The rules get the input exactly as the partial holds it,
 * as the AI SDK's own decision gets it.
 */
function callAsks(call: PendingCall, before: ModelMessage[], rules: HandoverRules): boolean {
  try {
    const { toolCallId, toolName, input } = call;
    const tool = own(rules.tools, toolName) as
      | { needsApproval?: unknown; contextSchema?: unknown }
      | undefined;
    const toolContext = own(rules.toolsContext, toolName) ?? rules.experimental_context;

    const toolApproval = rules.toolApproval;
    if (typeof toolApproval === "function") {
      return statusAnswerAsks(
        toolApproval({
          toolCall: { type: "tool-call", toolCallId, toolName, input },
          tools: rules.tools,
          toolsContext: rules.toolsContext,
          messages: before,
          runtimeContext: rules.runtimeContext,
        })
      );
    }
    const perTool = own(toolApproval, toolName);
    if (perTool !== undefined) {
      if (typeof perTool !== "function") return statusAsks(perTool);
      // A context the AI SDK validates against the tool's schema first is not ours to hand over.
      if (tool?.contextSchema) return true;
      return statusAnswerAsks(
        (perTool as Rule)(input, {
          toolCallId,
          messages: before,
          toolContext,
          runtimeContext: rules.runtimeContext,
        })
      );
    }

    const needsApproval = tool?.needsApproval;
    if (needsApproval === undefined || needsApproval === null) return false;
    if (typeof needsApproval !== "function") return Boolean(needsApproval);
    if (tool?.contextSchema) return true;
    const needs = (needsApproval as Rule)(input, {
      toolCallId,
      messages: before,
      context: toolContext,
      experimental_context: toolContext,
    });
    if (isThenable(needs)) {
      settle(needs);
      return true;
    }
    return needs !== false;
  } catch {
    return true;
  }
}

/** An answer a rule gave synchronously, as asks or not. One that comes later asks. */
function statusAnswerAsks(answer: unknown): boolean {
  if (isThenable(answer)) {
    settle(answer);
    return true;
  }
  return statusAsks(answer);
}

/**
 * The decision at the bound `streamText` call, which cannot wait: every call the route approved on
 * the user's behalf is decided from the rules this call has. Whether any needs the user.
 */
export function decideHandoverHoldNow(messages: unknown, rules: HandoverRules): boolean {
  const { calls, before } = preApprovedCalls(messages);
  for (const call of calls) {
    if (callAsks(call, before, rules)) return true;
  }
  return false;
}

/**
 * The calls of the handed-over step (`partial`) that `messages` end on an approval for: what the
 * call these messages go to would run. An approval for another step's call (a stale one, or a
 * sub-agent's) is not this step's.
 */
function stepCallsIn(messages: unknown, partial: readonly ModelMessage[]): PendingCall[] {
  const ids = new Set(preApprovedCalls(partial).calls.map((call) => call.toolCallId));
  return preApprovedCalls(messages).calls.filter((call) => ids.has(call.toolCallId));
}

/** Whether `messages` end on approvals for calls of the handed-over step: they carry the step. */
export function handoverStepCarried(messages: unknown, partial: readonly ModelMessage[]): boolean {
  return stepCallsIn(messages, partial).length > 0;
}

/**
 * Whether `tools` can run any call of the handed-over step that `messages` carry: a tool with an
 * `execute`. When one can, the AI SDK runs it from the step's approval, so the step has run (in part,
 * when its siblings have only a schema). When none can, the call runs nothing and the step is still
 * to be run by a later call. A call the `toolApproval` entry for its tool denies does not count: AI
 * SDK 7 runs nothing for it.
 */
export function handoverToolsCanRunAnyOfStep(
  messages: unknown,
  partial: readonly ModelMessage[],
  tools: unknown,
  toolApproval?: unknown
): boolean {
  return stepCallsIn(messages, partial).some(
    (call) =>
      typeof (own(tools, call.toolName) as { execute?: unknown } | undefined)?.execute ===
        "function" && !staticallyDenied(toolApproval, call.toolName)
  );
}

/**
 * Whether the `toolApproval` option (AI SDK 7) denies a call by a status it can know in advance: the
 * tool's own entry. AI SDK 7 runs nothing for a denied call. A function (the generic one, or a
 * tool's) can answer anything, so a call under one is not counted as denied.
 */
function staticallyDenied(toolApproval: unknown, toolName: string): boolean {
  if (typeof toolApproval === "function") return false;
  const perTool = own(toolApproval, toolName);
  return perTool !== undefined && typeof perTool !== "function" && statusType(perTool) === "denied";
}

/**
 * Whether `messages` replay a step that already ran (`ran`: its partial) with tools that need the
 * user for one of its calls: they still end on the step's synthesized approvals, with no result,
 * and a call of the step asks by the same rule the hold uses ({@link decideHandoverHoldNow}).
 */
export function decideHandoverReplay(
  messages: unknown,
  ran: readonly ModelMessage[],
  rules: HandoverRules
): boolean {
  const { before } = preApprovedCalls(messages);
  return stepCallsIn(messages, ran).some((call) => callAsks(call, before, rules));
}

/**
 * The rules a hold before `run` can read: the tools, and AI SDK 7's `toolApproval` option. They are
 * what a custom agent gives its own `streamText`.
 */
export type HandoverHoldRules = Pick<HandoverRules, "tools" | "toolApproval">;

/**
 * Whether a handed-over call's rules send it to the user, read without evaluating a function. A
 * `toolApproval` function, or a tool's `needsApproval` function, asks whatever it would answer: what
 * the agent's `streamText` will pass it (a context, other messages) cannot be known here, and a
 * `streamText` that is not the bound one has no hook, so the AI SDK would run an approved call from
 * history without checking again. It fails closed, and can over-ask. A `toolApproval` status asks
 * unless it is `approved`, `not-applicable` or `denied`; a denial is the AI SDK's to apply when the
 * call runs.
 * A `needsApproval` of `true` asks, `false` or absent does not.
 */
function callGatedBeforeRun(call: PendingCall, rules: HandoverHoldRules): boolean {
  const toolApproval = rules.toolApproval;
  if (typeof toolApproval === "function") return true;
  const perTool = own(toolApproval, call.toolName);
  if (perTool !== undefined) return typeof perTool === "function" || statusAsks(perTool);
  const needsApproval = (own(rules.tools, call.toolName) as { needsApproval?: unknown } | undefined)
    ?.needsApproval;
  return needsApproval !== undefined && needsApproval !== null && needsApproval !== false;
}

/**
 * Hold a step that has a call the route asked about, or that the agent's rules gate (see
 * {@link callGatedBeforeRun}): the tools on `chat.agent({ tools })`, or, for a custom agent, the
 * `tools` and `toolApproval` it passes. The hold is committed before `run`. With no rules, only a
 * call the route asked about holds. What only the bound `streamText` gates is decided at that call.
 */
export function holdHandoverPartial(partial: ModelMessage[], rules: HandoverHoldRules): HeldStep {
  const routeAsked = holdHandoverStep(partial, false);
  if (routeAsked.holds) return routeAsked;
  const { calls } = preApprovedCalls(partial);
  return holdHandoverStep(
    partial,
    calls.some((call) => callGatedBeforeRun(call, rules))
  );
}

/** A call of a held step that a stored copy of the reply already finished, with what it ended on. */
export type SettledCall = { toolCallId: string } & ({ output: unknown } | { errorText: string });

/**
 * The chunks that ask the user about a held step's calls the route did not ask about, on the message
 * the browser holds. None when there is nothing to ask: the route's own requests are already there.
 * A call the stored copy of the reply already finished is sent as finished, since the browser holds
 * it as pending and would never send the answer to the others.
 */
export function heldApprovalChunks(
  messageId: string,
  asked: readonly AskedApproval[],
  settled: readonly SettledCall[] = []
): UIMessageChunk[] {
  if (asked.length === 0 && settled.length === 0) return [];
  return [
    { type: "start", messageId },
    ...settled.map((call) =>
      "errorText" in call
        ? {
            type: "tool-output-error" as const,
            toolCallId: call.toolCallId,
            errorText: call.errorText,
          }
        : {
            type: "tool-output-available" as const,
            toolCallId: call.toolCallId,
            output: call.output,
          }
    ),
    ...asked.map((ask) => ({ type: "tool-approval-request" as const, ...ask })),
    { type: "finish" },
  ];
}

/**
 * Thrown by the bound `streamText` instead of calling the AI SDK, when a call a Head Start route
 * approved on the user's behalf needs the user. The turn is held whether or not the caller lets it
 * through: the agent records the hold before throwing.
 */
export class HandoverHeldSignal extends Error {
  constructor() {
    super(
      "This Head Start first turn is held: a tool call needs the user's approval, so the agent " +
        "asks them and the AI SDK runs the approved calls on the next turn."
    );
    this.name = "HandoverHeldSignal";
  }
}

/**
 * Thrown by a bound `streamText` that would replay a Head Start step which already ran in this turn
 * with a tool that needs the user for one of its calls: the AI SDK would run the approved call again
 * unasked. Internal: it is named so callers and tests can tell it from any other error.
 */
export class HandoverStepReplayError extends Error {
  constructor() {
    super(
      "This streamText call reuses a Head Start step that already ran in this turn, and one of " +
        "its tools needs approval. Pass messages that include the step's results, such as the " +
        "first call's response messages."
    );
    this.name = "HandoverStepReplayError";
  }
}
