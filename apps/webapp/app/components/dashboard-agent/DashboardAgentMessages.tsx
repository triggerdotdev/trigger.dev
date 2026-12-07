import type { UIMessage } from "@ai-sdk/react";
import { ArrowPathIcon, BookOpenIcon, XMarkIcon } from "@heroicons/react/20/solid";
import { isTrailingAgentRecord, type AgentIntent } from "@internal/dashboard-agent-contracts";
import { useNavigate } from "@remix-run/react";
import { memo, useMemo, useRef } from "react";
import { Button, LinkButton } from "~/components/primitives/Buttons";
import { Callout } from "~/components/primitives/Callout";
import { renderPart, toSafeUrl } from "~/components/runs/v3/agent/AgentMessageView";
import { useAnswerFeedback } from "./AnswerFeedback";
import { AlertActionBlock, AlertActionsProvider } from "./AlertActionBlock";
import type { ToolResultPayload } from "./alert-creation/draftPatch";
import { draftResultLines } from "./alert-creation/useCreationAgentSend";
import { sameOriginPath } from "./navigate-target";
import { IN_FLIGHT_TOOL_STATES, liveProgress, type TurnActivity } from "./progress-line";
import { useTranscriptAutoScroll } from "./useTranscriptAutoScroll";
import {
  ChatActionsRow,
  ChatCardSlot,
  ChatProgress,
  ChatSeries,
  ChatText,
  ChatTranscript,
  ChatTurn,
} from "./chat-layout";
import { reuseWinners } from "./investigation-winners";
import { stripModelImages } from "./model-markdown";
import {
  MonitoringPlanBlock,
  PlanMessagesProvider,
  useFollowedByPlan,
  useLiveProposal,
} from "./MonitoringPlanBlock";
import { activeTurnMessage } from "./active-turn";
import { isProsePart } from "./prose-part";
import { reportBlockFromToolPart } from "./report-block-adapter";
import { isTurnErrorMessageId, shouldShowLiveTurnError } from "./turn-error";
import type { ResolvedUri } from "./ReportView";
import { answerContinuesAfter } from "./view-actions";
import { ViewBlocks } from "./view-catalog";

export type { TurnActivity };

export type DashboardAgentMessagesProps = {
  messages: UIMessage[];
  activity: TurnActivity | null;
  error?: Error;
  onRetry?: () => void;
  /** Set to disable the retry button and say why, e.g. over the message cap. */
  retryDisabledReason?: string;
  onDismissError?: () => void;
  onIntent?: (intent: AgentIntent) => boolean | void;
  resolveUri?: (uri: string) => ResolvedUri | null;
  pagePaths?: Record<string, string>;
  /** Enables the thumbs on settled answers. */
  feedback?: { chatId: string; actionPath: string };
};

// Cached so a stripped message keeps its identity across renders and memoization holds:
// rebuilding it re-renders every tool-calling turn on each streamed token.
// Relies on @ai-sdk/react cloning a message per update: an SDK mutating one in place would
// keep serving the cached copy of its earlier state.
const strippedMessages = new WeakMap<UIMessage, UIMessage>();

export function stripStepParts(message: UIMessage): UIMessage {
  if (!message.parts?.some((p) => p.type === "step-start")) return message;
  const cached = strippedMessages.get(message);
  if (cached) return cached;
  const stripped = { ...message, parts: message.parts.filter((p) => p.type !== "step-start") };
  strippedMessages.set(message, stripped);
  return stripped;
}

function viewSpecFor(part: UIMessage["parts"][number]): { blocks: unknown[] } | null {
  const p = part as { type: string; output?: { blocks?: unknown[] } };
  if (p.type !== "tool-render_view") return null;
  return Array.isArray(p.output?.blocks) ? { blocks: p.output!.blocks! } : null;
}

export function blocksFor(part: UIMessage["parts"][number]): unknown[] | null {
  const spec = viewSpecFor(part);
  if (spec) return spec.blocks;
  const hostBlocks = hostViewBlocks(part);
  if (hostBlocks) return hostBlocks;
  const report = reportBlockFromToolPart(part);
  return report ? [report] : null;
}

function hostViewBlocks(part: UIMessage["parts"][number]): unknown[] | null {
  const p = part as { type: string; data?: { blocks?: unknown[] } };
  if (p.type !== "data-view") return null;
  return Array.isArray(p.data?.blocks) ? p.data!.blocks! : null;
}

// `blocksFor` minus the report branch, which the winner pass would only throw away:
// a report block is always `type: "report"`, so it can never be an investigation.
// Reports are parsed by the turn that renders them, not once per streamed token.
function investigationBlocksFor(part: UIMessage["parts"][number]): unknown[] | null {
  const spec = viewSpecFor(part);
  if (spec) return spec.blocks;
  return hostViewBlocks(part);
}

type InvestigationRef = { id: string; revision: number };

function investigationRef(block: unknown): InvestigationRef | null {
  const b = block as { type?: string; id?: string; revision?: number };
  if (b?.type !== "investigation" || typeof b.id !== "string") return null;
  return { id: b.id, revision: typeof b.revision === "number" ? b.revision : 0 };
}

/**
 * Per investigation id, the one `messageId:partIndex` allowed to render: highest revision.
 * Indexed over the same stripped parts the renderer walks, so the two agree on what part 0 is.
 */
export function winningInvestigationOccurrences(messages: UIMessage[]): Map<string, string> {
  const best = new Map<string, { revision: number; occurrence: string }>();
  for (const message of messages.map(stripStepParts)) {
    (message.parts ?? []).forEach((part, partIndex) => {
      for (const block of investigationBlocksFor(part) ?? []) {
        const ref = investigationRef(block);
        if (!ref) continue;
        const current = best.get(ref.id);
        if (!current || ref.revision >= current.revision) {
          best.set(ref.id, {
            revision: ref.revision,
            occurrence: `${message.id}:${partIndex}`,
          });
        }
      }
    });
  }
  return new Map([...best.entries()].map(([id, w]) => [id, w.occurrence]));
}

// The stable identity is the point: a fresh `Map` re-renders the whole transcript per token.
function useInvestigationWinners(messages: UIMessage[]): Map<string, string> {
  const previous = useRef<Map<string, string>>();
  const next = useMemo(() => winningInvestigationOccurrences(messages), [messages]);
  // oxlint-disable-next-line react/refs -- This ref intentionally coordinates an imperative integration outside React state.
  previous.current = reuseWinners(previous.current, next);
  // oxlint-disable-next-line react/refs -- This ref intentionally coordinates an imperative integration outside React state.
  return previous.current;
}

function withoutSupersededInvestigations(
  blocks: unknown[],
  occurrence: string,
  winners: Map<string, string> | undefined
): unknown[] {
  if (!winners) return blocks;
  return blocks.filter((block) => {
    const ref = investigationRef(block);
    return !ref || winners.get(ref.id) === occurrence;
  });
}

function isActionsBlock(block: unknown): boolean {
  return (block as { type?: unknown } | null)?.type === "actions";
}

/**
 * Buttons belong at the bottom of a turn, wherever the model emitted them: the actions
 * blocks are rendered after everything else, keeping their order among themselves.
 * Display only — the parts the turn walks are untouched.
 */
export function splitActionsBlocks<T>(blocks: T[]): { content: T[]; actions: T[] } {
  return {
    content: blocks.filter((block) => !isActionsBlock(block)),
    actions: blocks.filter(isActionsBlock),
  };
}

function renderDashboardPart(
  part: UIMessage["parts"][number],
  i: number,
  resolveUri?: (uri: string) => ResolvedUri | null
) {
  const p = part as {
    type: string;
    text?: string;
    url?: string;
    title?: string;
    state?: string;
  };
  const type = part.type as string;

  // A reasoning part with text is a note the model wrote for the user before a tool
  // call (see prose-part.ts), so it reads like the rest of the answer.
  if (type === "text" || type === "reasoning") {
    return isProsePart(p) ? (
      <ChatText key={i} text={stripModelImages(p.text ?? "")} resolveUri={resolveUri} />
    ) : null;
  }

  if (type === "tool-update_alert_draft" && p.state === "output-available") {
    const output = (part as { output?: ToolResultPayload }).output;
    if (!output || typeof output !== "object") return null;
    return draftResultLines(output).map((line, index) => (
      <ChatText key={`${i}:${index}`} text={line.text} />
    ));
  }

  if (type === "tool-plan_monitoring" && p.state === "output-available") {
    const plan = part as { toolCallId?: string; output?: unknown };
    return (
      <MonitoringPlanBlock key={i} planKey={plan.toolCallId ?? String(i)} output={plan.output} />
    );
  }

  if (type === "tool-resolve_monitoring_alert" && p.state === "output-available") {
    const call = part as { toolCallId?: string; output?: unknown };
    return (
      <AlertActionBlock key={i} toolCallId={call.toolCallId ?? String(i)} output={call.output} />
    );
  }

  if (type.startsWith("tool-")) {
    // In-flight calls render nothing here; `liveProgress` owns the turn's progress line.
    if (IN_FLIGHT_TOOL_STATES.has(p.state ?? "")) return null;
    if (p.state === "output-error") return renderPart(part, i);
    return null;
  }

  return renderPart(part, i);
}

function citationFor(part: UIMessage["parts"][number]): { url: string; label: string } | null {
  const p = part as { type: string; url?: string; title?: string };
  if (p.type !== "source-url") return null;
  const url = toSafeUrl(p.url);
  const label = p.title || p.url;
  return url && label ? { url, label } : null;
}

function CitationButton({ url, label }: { url: string; label: string }) {
  const navigate = useNavigate();
  const path = typeof window === "undefined" ? null : sameOriginPath(url, window.location.origin);

  if (path) {
    return (
      <Button variant="docs/small" LeadingIcon={BookOpenIcon} onClick={() => navigate(path)}>
        {label}
      </Button>
    );
  }

  return (
    <LinkButton to={url} variant="docs/small" LeadingIcon={BookOpenIcon}>
      {label}
    </LinkButton>
  );
}

function messageText(message: UIMessage): string {
  return (
    message.parts
      ?.filter((part) => part.type === "text")
      .map((part) => (part as { type: "text"; text: string }).text)
      .join("") ?? ""
  );
}

function copyableText(message: UIMessage): string {
  return (
    message.parts
      ?.filter((part) => isProsePart(part as { type?: string; text?: string }))
      .map((part) => stripModelImages((part as { text: string }).text))
      .filter((chunk) => chunk.trim())
      .join("\n\n") ?? ""
  );
}

const turnTexts = new WeakMap<UIMessage, string>();

function turnText(message: UIMessage): string {
  let text = turnTexts.get(message);
  if (text === undefined) {
    text = copyableText(message);
    turnTexts.set(message, text);
  }
  return text;
}

export function seriesCopyText(messages: UIMessage[]): string {
  return messages
    .map(turnText)
    .filter((chunk) => chunk.trim())
    .join("\n\n");
}

function rendersTurn(message: UIMessage): boolean {
  return message.role === "user" || (message.role === "assistant" && !!message.parts?.length);
}

function hasLiveProposal(
  message: UIMessage,
  isLiveProposal: ReturnType<typeof useLiveProposal>
): boolean {
  return (message.parts ?? []).some((part, i) => isLiveProposal(part, i));
}

const DashboardAgentTurn = memo(function DashboardAgentTurn({
  message,
  onIntent,
  resolveUri,
  pagePaths,
  investigationWinners,
}: {
  message: UIMessage;
  onIntent?: (intent: AgentIntent) => boolean | void;
  resolveUri?: (uri: string) => ResolvedUri | null;
  pagePaths?: Record<string, string>;
  /** See {@link winningInvestigationOccurrences}. */
  investigationWinners?: Map<string, string>;
}) {
  const isLiveProposal = useLiveProposal();
  const followedByPlan = useFollowedByPlan(message.id);
  if (message.role === "user") {
    return (
      <ChatTurn speaker="user">
        <ChatText speaker="user" text={messageText(message)} />
      </ChatTurn>
    );
  }
  if (message.role !== "assistant") return null;
  const parts = message.parts ?? [];
  if (parts.length === 0) return null;

  // Null for a part that renders no view at all; an empty array for one whose blocks were
  // all superseded. Both skip the part, only the first falls through to the other renderers.
  const blocksByPart = parts.map((part, i) => {
    const raw = blocksFor(part);
    return raw
      ? withoutSupersededInvestigations(raw, `${message.id}:${i}`, investigationWinners)
      : null;
  });
  const body: React.ReactNode[] = [];
  const actionRows: React.ReactNode[] = [];
  const liveProposal = parts.some((part, i) => isLiveProposal(part, i));
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    const prose = part.type === "text" || part.type === "reasoning";
    if (liveProposal && prose) continue;

    const blocks = blocksByPart[i];
    if (blocks) {
      // `answered` stays keyed on the emission index: the reorder is display only.
      const slot = (list: unknown[], key: string) => (
        <ChatCardSlot key={key}>
          <ViewBlocks
            blocks={list as never}
            onIntent={onIntent}
            resolveUri={resolveUri}
            pagePaths={pagePaths}
            answered={answerContinuesAfter(parts as never, i)}
            followedByPlan={followedByPlan}
          />
        </ChatCardSlot>
      );
      const { content, actions } = splitActionsBlocks(blocks);
      if (content.length > 0) body.push(slot(content, `${i}`));
      if (actions.length > 0) actionRows.push(slot(actions, `actions-${i}`));
      continue;
    }

    if (citationFor(part)) {
      const start = i;
      const buttons: React.ReactNode[] = [];
      while (i < parts.length) {
        const citation = citationFor(parts[i]!);
        if (!citation) break;
        buttons.push(<CitationButton key={i} url={citation.url} label={citation.label} />);
        i++;
      }
      i--;
      body.push(<ChatActionsRow key={`citations-${start}`}>{buttons}</ChatActionsRow>);
      continue;
    }

    const rendered = renderDashboardPart(part, i, resolveUri);
    if (part.type === "tool-plan_monitoring") actionRows.push(rendered);
    else body.push(rendered);
  }

  return (
    <ChatTurn>
      {body}
      {actionRows}
    </ChatTurn>
  );
});

function SeriesTurns({
  messages,
  working,
  feedback,
  ...turnProps
}: {
  messages: UIMessage[];
  working: boolean;
  onIntent?: (intent: AgentIntent) => boolean | void;
  resolveUri?: (uri: string) => ResolvedUri | null;
  pagePaths?: Record<string, string>;
  investigationWinners?: Map<string, string>;
  feedback?: { chatId: string; actionPath: string };
}) {
  const answerFeedback = useAnswerFeedback(feedback?.chatId ?? "", feedback?.actionPath ?? "");
  const isLiveProposal = useLiveProposal();
  const series: UIMessage[][] = [];
  for (const message of messages.filter(rendersTurn)) {
    const last = series.at(-1);
    if (last?.[0]?.role === message.role) last.push(message);
    else series.push([message]);
  }
  const active = working ? activeTurnMessage(messages) : undefined;
  const shown = active
    ? messages
        .slice(0, messages.indexOf(active) + 1)
        .filter(rendersTurn)
        .at(-1)
    : undefined;
  const streamingSeries = shown ? series.find((group) => group.includes(shown)) : undefined;
  return series.map((group) => {
    const reply = group
      .filter((m) => !isTrailingAgentRecord(m.id) && !isTurnErrorMessageId(m.id))
      .at(-1);
    const rating =
      feedback && reply && group[0]!.role === "assistant"
        ? answerFeedback.forSeries(group[0]!.id, reply.id, group !== streamingSeries)
        : undefined;
    return (
      <ChatSeries
        key={group[0]!.id}
        actions={rating?.actions}
        copyText={
          group === streamingSeries || group[0]!.role !== "assistant"
            ? undefined
            : seriesCopyText(group.filter((m) => !hasLiveProposal(m, isLiveProposal)))
        }
      >
        {group.map((message) => (
          <DashboardAgentTurn key={message.id} message={message} {...turnProps} />
        ))}
      </ChatSeries>
    );
  });
}

export function DashboardAgentTurns({
  messages,
  activity,
  error,
  onRetry,
  retryDisabledReason,
  onDismissError,
  onIntent,
  resolveUri,
  pagePaths,
  feedback,
}: DashboardAgentMessagesProps) {
  // Must be the exact parts the turns render: the winners map keys by part index.
  const stripped = useMemo(() => messages.map(stripStepParts), [messages]);

  // Must not go null mid-flight: null unmounts the line and it blinks. The error
  // callout below legitimately renders after it.
  const progress = liveProgress(stripped, activity);

  const investigationWinners = useInvestigationWinners(stripped);

  const liveError = shouldShowLiveTurnError(error, stripped) ? error : undefined;

  return (
    <PlanMessagesProvider messages={stripped}>
      <AlertActionsProvider messages={stripped}>
        <SeriesTurns
          messages={stripped}
          working={activity !== null}
          onIntent={onIntent}
          resolveUri={resolveUri}
          pagePaths={pagePaths}
          feedback={feedback}
          investigationWinners={investigationWinners}
        />
        {progress && (
          <ChatTurn>
            <ChatProgress>{progress.label}</ChatProgress>
          </ChatTurn>
        )}
        {/* Suppressed once the transcript ends in the stored record of this same
          failure, so a reload doesn't show the callout and the record together. */}
        {liveError && (
          <ChatTurn>
            <ChatCardSlot>
              <Callout
                variant="error"
                cta={
                  (onRetry || onDismissError) && (
                    <ChatActionsRow>
                      {onRetry && (
                        <Button
                          variant="primary/small"
                          LeadingIcon={ArrowPathIcon}
                          onClick={onRetry}
                          disabled={!!retryDisabledReason}
                          tooltip={retryDisabledReason}
                          aria-label={
                            retryDisabledReason ? `Try again — ${retryDisabledReason}` : undefined
                          }
                        >
                          Try again
                        </Button>
                      )}
                      {onDismissError && (
                        <Button
                          variant="minimal/small"
                          LeadingIcon={XMarkIcon}
                          onClick={onDismissError}
                          aria-label="Dismiss error"
                        />
                      )}
                    </ChatActionsRow>
                  )
                }
              >
                {liveError.message}
              </Callout>
            </ChatCardSlot>
          </ChatTurn>
        )}
      </AlertActionsProvider>
    </PlanMessagesProvider>
  );
}

export function DashboardAgentMessages(props: DashboardAgentMessagesProps) {
  const rootRef = useTranscriptAutoScroll(props.messages, props.activity);

  return (
    <ChatTranscript contentRef={rootRef}>
      <DashboardAgentTurns {...props} />
    </ChatTranscript>
  );
}
