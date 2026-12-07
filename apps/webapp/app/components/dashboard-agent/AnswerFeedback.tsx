import {
  HandThumbDownIcon as HandThumbDownSolidIcon,
  HandThumbUpIcon as HandThumbUpSolidIcon,
} from "@heroicons/react/20/solid";
import { HandThumbDownIcon, HandThumbUpIcon } from "@heroicons/react/24/outline";
import {
  DASHBOARD_AGENT_ANSWER_RATING_LIMITS,
  DASHBOARD_AGENT_ANSWER_RATING_REASONS,
  type DashboardAgentAnswerRating,
  type DashboardAgentAnswerRatingKind,
  type DashboardAgentAnswerRatingReason,
} from "@internal/dashboard-agent-contracts";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "~/components/primitives/Buttons";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/primitives/Dialog";
import { ShortcutKey } from "~/components/primitives/ShortcutKey";
import { TextArea } from "~/components/primitives/TextArea";
import { ToastUI } from "~/components/primitives/Toast";
import { cn } from "~/utils/cn";

type FeedbackEntry = {
  rating?: DashboardAgentAnswerRating;
  dialogOpen: boolean;
  messageId?: string;
  dialog?: number;
};

type Confirmed = { rating?: DashboardAgentAnswerRating };

const EMPTY_ENTRY: FeedbackEntry = { dialogOpen: false };

const REASON_LABELS: Record<DashboardAgentAnswerRatingReason, string> = {
  incorrect_information: "Incorrect information",
  didnt_follow_instructions: "Didn't follow instructions",
  couldnt_complete_task: "Couldn't complete the task",
  not_helpful: "Not helpful",
  other: "Other",
};

type FeedbackPost = {
  chatId: string;
  messageId: string;
  kind: DashboardAgentAnswerRatingKind;
  rating: DashboardAgentAnswerRating;
  previousRating?: DashboardAgentAnswerRating;
  reasons?: DashboardAgentAnswerRatingReason[];
  comment?: string;
};

function feedbackBody(post: FeedbackPost): FormData {
  const body = new FormData();
  body.set("intent", "rate");
  body.set("chatId", post.chatId);
  body.set("messageId", post.messageId);
  body.set("kind", post.kind);
  body.set("rating", post.rating);
  if (post.previousRating) body.set("previousRating", post.previousRating);
  if (post.reasons?.length) body.set("reasons", JSON.stringify(post.reasons));
  if (post.comment) body.set("comment", post.comment);
  return body;
}

async function postFeedback(actionPath: string, post: FeedbackPost): Promise<boolean> {
  try {
    const res = await fetch(actionPath, { method: "POST", body: feedbackBody(post) });
    if (!res.ok) return false;
    const data = (await res.json()) as { ok?: unknown };
    return data.ok === true;
  } catch {
    return false;
  }
}

function toastSuccess() {
  toast.custom((t) => (
    <ToastUI variant="success" message="Thanks for your feedback!" t={t as string} />
  ));
}

function toastFailure() {
  toast.custom((t) => <ToastUI variant="error" message="Couldn't send feedback" t={t as string} />);
}

export type SeriesFeedback = { actions: React.ReactNode };

export function useAnswerFeedback(chatId: string, actionPath: string) {
  const [entries, setEntries] = useState<Record<string, FeedbackEntry>>({});
  const latest = useRef(entries);
  useEffect(() => {
    latest.current = entries;
  });
  const tokens = useRef<Record<string, number>>({});
  const confirmed = useRef<Record<string, Confirmed>>({});
  const dialogs = useRef(0);
  const downButtons = useRef<Record<string, HTMLButtonElement | null>>({});
  const entryOf = (key: string) => entries[key] ?? EMPTY_ENTRY;
  const patch = (key: string, next: Partial<FeedbackEntry>) =>
    setEntries((prev) => ({ ...prev, [key]: { ...(prev[key] ?? EMPTY_ENTRY), ...next } }));
  const nextToken = (key: string) => {
    const token = (tokens.current[key] ?? 0) + 1;
    tokens.current[key] = token;
    return token;
  };

  const rate = async (key: string, lastId: string, rating: DashboardAgentAnswerRating) => {
    const before = entryOf(key);
    if (before.rating === rating) {
      if (rating === "down" && !before.dialogOpen)
        patch(key, { dialogOpen: true, dialog: ++dialogs.current });
      return;
    }
    const messageId = before.messageId ?? lastId;
    const token = nextToken(key);
    patch(key, {
      messageId,
      rating,
      dialogOpen: rating === "down",
      dialog: rating === "down" ? ++dialogs.current : before.dialog,
    });
    const ok = await postFeedback(actionPath, {
      chatId,
      messageId,
      kind: "rating",
      rating,
      previousRating: before.rating,
    });
    if (ok) {
      const known = confirmed.current[key];
      if (known?.rating !== rating) confirmed.current[key] = { rating };
      if (rating === "up" && tokens.current[key] === token) toastSuccess();
      return;
    }
    if (tokens.current[key] === token) {
      patch(key, { rating: confirmed.current[key]?.rating, dialogOpen: false });
    }
    toastFailure();
  };

  const submit = async (
    key: string,
    details: { reasons: DashboardAgentAnswerRatingReason[]; comment: string }
  ) => {
    const { messageId, dialog } = entryOf(key);
    const token = nextToken(key);
    const ok = await postFeedback(actionPath, {
      chatId,
      messageId: messageId!,
      kind: "details",
      rating: "down",
      reasons: details.reasons,
      comment: details.comment,
    });
    if (!ok) return toastFailure();
    confirmed.current[key] = { rating: "down" };
    if (tokens.current[key] === token) toastSuccess();
    const current = latest.current[key];
    if (!current?.dialogOpen || current.dialog !== dialog) return;
    close(key);
  };

  const close = (key: string) => {
    patch(key, { dialogOpen: false });
  };

  const forSeries = (key: string, lastId: string, settled: boolean): SeriesFeedback => {
    const entry = entryOf(key);
    return {
      actions:
        settled || entry.dialogOpen ? (
          <>
            {settled ? (
              <RatingButtons
                rating={entry.rating}
                onRate={(r) => void rate(key, lastId, r)}
                downRef={(el) => (downButtons.current[key] = el)}
              />
            ) : null}
            <FeedbackDialog
              open={entry.dialogOpen}
              onSubmit={(details) => submit(key, details)}
              onClose={() => close(key)}
              onCloseFocus={() => downButtons.current[key]?.focus()}
            />
          </>
        ) : undefined,
    };
  };

  return { forSeries };
}

const THUMB_BUTTON =
  "flex h-5 shrink-0 cursor-pointer items-center justify-center rounded border border-transparent bg-transparent px-1 text-text-dimmed transition-opacity hover:border-border-bright hover:bg-background-raised hover:text-text-bright focus-custom";
const HIDDEN_UNTIL_HOVER =
  "opacity-0 group-hover/series:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100";

const THUMBS = [
  { value: "up", label: "Good answer", Outline: HandThumbUpIcon, Solid: HandThumbUpSolidIcon },
  {
    value: "down",
    label: "Bad answer",
    Outline: HandThumbDownIcon,
    Solid: HandThumbDownSolidIcon,
  },
] as const;

function RatingButtons({
  rating,
  onRate,
  downRef,
}: {
  rating?: DashboardAgentAnswerRating;
  onRate: (rating: DashboardAgentAnswerRating) => void;
  downRef: (el: HTMLButtonElement | null) => void;
}) {
  return (
    <>
      {THUMBS.map(({ value, label, Outline, Solid }) => {
        const selected = rating === value;
        const Glyph = selected ? Solid : Outline;
        return (
          <button
            key={value}
            ref={value === "down" ? downRef : undefined}
            type="button"
            aria-label={label}
            aria-pressed={selected}
            onClick={() => onRate(value)}
            className={cn(THUMB_BUTTON, HIDDEN_UNTIL_HOVER, selected && "text-text-bright")}
          >
            <Glyph className="size-3" />
          </button>
        );
      })}
    </>
  );
}

const CHIP = "rounded-full border px-3 py-1 text-sm transition focus-custom cursor-pointer";

function FeedbackDialog({
  open,
  onSubmit,
  onClose,
  onCloseFocus,
}: {
  open: boolean;
  onCloseFocus: () => void;
  onSubmit: (details: {
    reasons: DashboardAgentAnswerRatingReason[];
    comment: string;
  }) => Promise<void>;
  onClose: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      {open ? (
        <FeedbackForm onSubmit={onSubmit} onClose={onClose} onCloseFocus={onCloseFocus} />
      ) : null}
    </Dialog>
  );
}

function FeedbackForm({
  onSubmit,
  onClose,
  onCloseFocus,
}: {
  onCloseFocus: () => void;
  onSubmit: (details: {
    reasons: DashboardAgentAnswerRatingReason[];
    comment: string;
  }) => Promise<void>;
  onClose: () => void;
}) {
  const [reasons, setReasons] = useState<DashboardAgentAnswerRatingReason[]>([]);
  const [comment, setComment] = useState("");
  const [sending, setSending] = useState(false);
  const refocus = useRef(onCloseFocus);
  useEffect(() => {
    refocus.current = onCloseFocus;
  });
  useEffect(() => () => refocus.current(), []);
  const send = () => {
    if (sending) return;
    setSending(true);
    void onSubmit({ reasons, comment: comment.trim() }).finally(() => setSending(false));
  };
  const content = useRef<HTMLDivElement>(null);
  const latestSend = useRef(send);
  useEffect(() => {
    latestSend.current = send;
  });
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Enter" || !(e.metaKey || e.ctrlKey) || e.isComposing) return;
      if (!(e.target instanceof Node) || !content.current?.contains(e.target)) return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) latestSend.current();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);
  const toggle = (id: DashboardAgentAnswerRatingReason) =>
    setReasons((prev) => (prev.includes(id) ? prev.filter((r) => r !== id) : [...prev, id]));
  return (
    <DialogContent
      ref={content}
      className="sm:max-w-md"
      aria-describedby={undefined}
      onCloseAutoFocus={(e) => e.preventDefault()}
      onEscapeKeyDown={(e) => {
        if (e.isComposing) e.preventDefault();
      }}
    >
      <DialogHeader>
        <DialogTitle>What went wrong?</DialogTitle>
      </DialogHeader>
      <div className="flex flex-col gap-3 pt-3">
        <div role="group" aria-label="Reasons" className="flex flex-wrap gap-2">
          {DASHBOARD_AGENT_ANSWER_RATING_REASONS.map((id) => {
            const selected = reasons.includes(id);
            return (
              <button
                key={id}
                type="button"
                aria-pressed={selected}
                onClick={() => toggle(id)}
                className={cn(
                  CHIP,
                  selected
                    ? "border-indigo-500 bg-indigo-500/10 text-text-bright"
                    : "border-grid-bright text-text-dimmed hover:border-charcoal-600 hover:text-text-bright"
                )}
              >
                {REASON_LABELS[id]}
              </button>
            );
          })}
        </div>
        <TextArea
          rows={4}
          aria-label="Tell us more"
          placeholder="Tell us more (optional)"
          maxLength={DASHBOARD_AGENT_ANSWER_RATING_LIMITS.comment}
          value={comment}
          onChange={(e) => setComment(e.target.value)}
        />
      </div>
      <DialogFooter>
        <Button variant="tertiary/medium" onClick={onClose}>
          Cancel
        </Button>
        <Button variant="primary/medium" disabled={sending} onClick={send}>
          <span className="flex items-center gap-x-2.5">
            Submit feedback
            <ShortcutKey
              shortcut={{ modifiers: ["mod"], key: "enter" }}
              variant="medium"
              className="-ml-0.5 -mr-1.5 justify-self-center rounded border-white/40 text-white group-hover/button:border-white/60 group-hover/button:text-white"
            />
          </span>
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}
