// The New alert panel of Ask Trigger in Agent mode, floating: the request, the first step's card
// (what to watch), the composer, the Agent/Manual toggle and the AI disclosure. Drawn from source
// and a reference screenshot; the webapp files it mirrors are its `sources` in
// lib/dashboard-figures.ts.
import { ArrowUpIcon, ChevronUpDownIcon } from "@heroicons/react/20/solid";
import type { ReactNode } from "react";
import * as I from "./icons";

type Icon = (props: { className?: string }) => ReactNode;

// The area chips, in registry order (flow-state.ts areaChips; Queues hidden without queue metrics).
const areas: { label: string; icon: Icon }[] = [
  { label: "Runs", icon: I.RunsIcon },
  { label: "Health", icon: I.RadarPulseIcon },
  { label: "Limits", icon: I.LimitsIcon },
  { label: "Errors", icon: I.ErrorsIcon },
];

// ChatWizardCard ROW.
const row = "flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm tabular-nums";
// Button minimal/small with ICON_BUTTON.
const iconButton =
  "flex items-center justify-center rounded-[3px] h-6 aspect-square min-w-0 px-1 text-text-dimmed";

/** app/assets/icons/ChatFloatingPanel.tsx (the panel's mode menu, floating). */
function ChatFloatingPanelIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none">
      <path
        d="M19 5H5C3.89543 5 3 5.89543 3 7V17C3 18.1046 3.89543 19 5 19H19C20.1046 19 21 18.1046 21 17V7C21 5.89543 20.1046 5 19 5Z"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinejoin="round"
      />
      <path
        d="M17 10H15C14.4477 10 14 10.4477 14 11V15C14 15.5523 14.4477 16 15 16H17C17.5523 16 18 15.5523 18 15V11C18 10.4477 17.5523 10 17 10Z"
        fill="currentColor"
      />
    </svg>
  );
}

/** app/assets/icons/EditPencilIcon.tsx (the Manual segment). */
function EditPencilIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none">
      <path
        d="M18.7573 3.6275L20.3732 5.24335C21.1542 6.0244 21.1542 7.29073 20.3732 8.07178L9.72032 18.7246C9.57777 18.8671 9.3957 18.9631 9.19759 19.0002L4.03377 19.9669L5.00052 14.8031C5.03765 14.6051 5.1336 14.4229 5.27604 14.2804L15.9289 3.6275C16.71 2.84645 17.9763 2.84645 18.7573 3.6275Z"
        stroke="currentColor"
        strokeWidth="2"
      />
      <line x1="17.6464" y1="10.3536" x2="13.6464" y2="6.35355" stroke="currentColor" />
      <path d="M13 21L21 21" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
      <path d="M18 17L21 17" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

export function AlertsNewFigure() {
  return (
    <div className="h-full bg-background-dimmed p-1">
      {/* CreationChatShell, floating. */}
      <div className="flex h-full min-h-0 flex-col rounded-xl border border-grid-bright bg-background-bright shadow-lg">
        {/* DashboardPanelHeader */}
        <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-grid-bright px-2">
          <div className="flex min-w-0 items-center gap-1 px-1">
            <span className="truncate text-sm font-medium text-text-bright">New alert</span>
            <ChevronUpDownIcon className="size-4 text-text-dimmed" />
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <div className="flex size-6 items-center justify-center rounded-[3px] text-text-dimmed">
              <ChatFloatingPanelIcon className="size-4" />
            </div>
            <div className="flex aspect-square h-6 items-center justify-center p-1">
              <I.CloseIcon className="size-4 text-text-dimmed" />
            </div>
          </div>
        </div>
        {/* ChatTranscript: the request, then the step card. */}
        <div className="flex min-h-0 flex-1 flex-col justify-between gap-4 px-3 py-4">
          <div className="flex justify-end">
            <div className="max-w-[80%] rounded-lg bg-background-raised px-4 py-2.5 text-sm text-text-bright">
              <div className="whitespace-pre-wrap">Create a new alert</div>
            </div>
          </div>
          {/* ChatWizardCard */}
          <div
            data-mark="watch"
            data-mark-badge="below"
            className="flex flex-col rounded-lg border border-grid-bright bg-background-dimmed shadow-lg"
          >
            <div className="flex shrink-0 flex-wrap items-start gap-x-0.5 px-3 pb-2 pt-3">
              <div className="min-w-0 flex-1 pl-0.5 pt-0.5">
                <span className="block truncate font-sans text-sm font-medium text-text-bright">
                  What would you like me to watch?
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-0.5">
                <div className={`${iconButton} opacity-50`}>
                  <I.ChevronLeftIcon className="size-3.5" />
                </div>
                <span className="text-xs tabular-nums text-text-dimmed">1 of 6</span>
                <div className={iconButton}>
                  <I.ChevronRightIcon className="size-3.5" />
                </div>
                <div className={iconButton}>
                  <I.CloseIcon className="size-3.5" />
                </div>
              </div>
            </div>
            <div className="divide-y divide-grid-bright border-t border-grid-bright">
              {areas.map((area) => (
                <div key={area.label} className={`${row} text-text-bright`}>
                  <area.icon className="size-4 shrink-0 text-text-dimmed" />
                  <span className="min-w-0 flex-1">{area.label}</span>
                </div>
              ))}
              <div className={`${row} text-text-bright`}>
                <span className="min-w-0 flex-1">Show me what I can watch</span>
                <I.ArrowRightIcon className="size-4 shrink-0 text-text-dimmed" />
              </div>
            </div>
          </div>
        </div>
        {/* CreationComposer */}
        <div className="flex shrink-0 flex-col gap-1.5 bg-background-bright px-3 pb-3 pt-1">
          <div className="rounded-md border border-border-bright/50 bg-background-bright p-1">
            <div className="flex items-end gap-1">
              <div className="flex-1 px-1.5 py-0.5 text-sm leading-[1.5] text-text-dimmed">
                Ask anything…
              </div>
              {/* primary/small, disabled with an empty message. */}
              <div className="flex aspect-square h-7 min-w-0 items-center justify-center rounded-[3px] border border-lavender-500 bg-accent-fill p-1 opacity-50">
                <ArrowUpIcon className="size-4 text-white" />
              </div>
            </div>
          </div>
        </div>
        {/* The mode row: AgentManualToggle and NewChatButton. */}
        <div className="flex min-w-0 items-center justify-between gap-2 bg-background-bright px-3 pb-3 pt-1.5">
          <div
            data-mark="mode"
            className="inline-flex items-center rounded-full border border-grid-bright p-0.5 h-6 text-xs"
          >
            <div className="relative flex items-center rounded-full h-5 px-1.5 text-text-bright bg-background-raised">
              <span className="relative flex">
                <I.AISparkleIcon className="size-3" />
              </span>
              <span className="relative whitespace-nowrap pl-1.5">Agent</span>
            </div>
            <div className="relative flex items-center rounded-full h-5 px-1.5 text-text-dimmed">
              <span className="relative flex">
                <EditPencilIcon className="size-3 text-text-dimmed" />
              </span>
            </div>
          </div>
          <div className="mr-[6px] flex aspect-square h-6 shrink-0 items-center justify-center p-1">
            <I.PlusIcon className="size-4 text-text-dimmed" />
          </div>
        </div>
        {/* AgentAiDisclosure */}
        <div className="px-3 pb-3 font-sans text-xs font-normal text-text-dimmed text-balance text-center opacity-70">
          Ask Trigger is an AI assistant and can make mistakes.
        </div>
      </div>
    </div>
  );
}
