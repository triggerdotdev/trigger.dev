// The Alerts page list, side menu cropped off: the header, the filters with New alert, and the
// alerts table with one alert per status. Drawn from source and a reference screenshot; the
// webapp files it mirrors are its `sources` in lib/dashboard-figures.ts.
import { Square3Stack3DIcon } from "@heroicons/react/20/solid";
import type { ReactNode } from "react";
import {
  AskTriggerButton,
  Button,
  PageHeader,
  SearchField,
  tableHeader,
  tableRow,
  td,
  th,
} from "./chrome";
import * as I from "./icons";

type Status = "needs_attention" | "active" | "inactive";
type Area = "limits" | "query" | "errors" | "health" | "grouped" | "runs";

// AlertStatusBadge.tsx: STYLES and LABELS.
const STATUS: Record<Status, { label: string; className: string }> = {
  needs_attention: { label: "Needs attention", className: "bg-error/10 text-error" },
  active: { label: "Active", className: "bg-success/10 text-success" },
  inactive: { label: "Inactive", className: "bg-charcoal-600/20 text-text-dimmed" },
};

// domainIcons.ts: AREA_LABEL and AREA_ICON.
const AREA: Record<Area, { label: string; icon: (props: { className?: string }) => ReactNode }> = {
  limits: { label: "Limits", icon: I.LimitsIcon },
  query: { label: "Custom", icon: I.CodeSquareIcon },
  errors: { label: "Errors", icon: I.ErrorsIcon },
  health: { label: "Health", icon: I.RadarPulseIcon },
  grouped: { label: "Grouped", icon: Square3Stack3DIcon },
  runs: { label: "Runs", icon: I.RunsIcon },
};

type Row = {
  status: Status;
  name: string;
  area: Area;
  last: string;
  /** The 24 activity buckets with a raise, if any. */
  raised?: number;
  /** Groups and inactive alerts can't be grouped, so they have no checkbox. */
  groupable: boolean;
};

const rows: Row[] = [
  {
    status: "needs_attention",
    name: "Any of 5 limits",
    area: "limits",
    last: "2 days ago",
    groupable: true,
  },
  { status: "active", name: "Failed runs per hour", area: "query", last: "–", groupable: true },
  { status: "active", name: "A new error appearing", area: "errors", last: "–", groupable: true },
  {
    status: "active",
    name: "Execution health degrading",
    area: "health",
    last: "–",
    groupable: true,
  },
  {
    status: "active",
    name: "Limits & health",
    area: "grouped",
    last: "quiet for 3 minutes",
    raised: 12,
    groupable: false,
  },
  {
    status: "active",
    name: "Runs taking too long",
    area: "runs",
    last: "quiet for 3 minutes",
    raised: 12,
    groupable: true,
  },
  {
    status: "inactive",
    name: "Group of 2 alerts",
    area: "grouped",
    last: "2 hours ago",
    groupable: false,
  },
];

const checkbox =
  "inline-block size-4 align-middle rounded-sm border border-border-bright bg-transparent";
// secondary/small SelectTrigger (the Status and Watching filters).
const chip =
  "flex h-6 items-center gap-1 rounded border border-border-bright/50 shadow-xs bg-secondary pl-1.5 pr-2 text-xs text-text-bright";

/** TableHeaderCell with a tooltip: the label, then an info icon. */
function Info({ children }: { children: ReactNode }) {
  return (
    <div className="flex items-center gap-1">
      {children}
      <span className="h-fit">
        <I.InformationCircleIcon className="size-3.5 text-text-dimmed flex-0" />
      </span>
    </div>
  );
}

/** StateBarsCell: one bar per bucket (minPointSize 1) over the reference line. */
function Activity({ raised }: { raised?: number }) {
  return (
    <div className="relative flex h-6 w-28 items-end gap-px rounded-sm">
      {[...Array(24)].map((_, index) => (
        <div
          key={index}
          // EVENT_CHART_COLOR in ActivityBars.tsx, the bars' fill.
          className={`flex-1 bg-[#6c5ce7] ${index === raised ? "h-full" : "h-px"}`}
        />
      ))}
      <div className="absolute inset-x-0 bottom-0 h-px bg-border-bright" />
    </div>
  );
}

export function AlertsFigure() {
  return (
    <div className="h-full bg-background-dimmed">
      <PageHeader title="Alerts">
        <AskTriggerButton />
      </PageHeader>
      {/* FiltersBar */}
      <div className="flex items-start justify-between gap-x-2 border-b border-grid-bright p-2">
        <div className="flex flex-row flex-wrap items-center gap-1.5">
          <SearchField placeholder="Search alerts…" />
          <div className={chip}>
            <div className="grid size-4 place-items-center">
              <div className="size-[75%] rounded-full border-2 border-text-bright" />
            </div>
            <span className="ml-1">Status</span>
          </div>
          <div className={chip}>
            <I.CodeSquareIcon className="size-4" />
            <span className="ml-1">Watching</span>
          </div>
          <div className="flex items-center h-6 bg-secondary rounded pl-1.5 gap-1.5 text-xs shadow-xs text-text-bright border border-border-bright/50 pr-2">
            <div className="flex items-start leading-4 gap-0.5">
              <div className="mt-[-0.5px] flex items-center gap-1.5">
                <I.CalendarIcon className="size-4" />
                <div className="text-text-bright">
                  <span>Occurred</span>:
                </div>
              </div>
              <div className="text-text-dimmed">7 days</div>
            </div>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button variant="primary" icon={I.PlusIcon} mark="new-alert" markBadge="left">
            New alert
          </Button>
          <div
            data-mark="more"
            data-mark-badge="below"
            className="flex size-6 items-center justify-center rounded-[3px] text-text-dimmed"
          >
            <I.EllipsisVerticalIcon className="size-5" />
          </div>
        </div>
      </div>
      <div className="whitespace-nowrap">
        <div className="table w-full">
          <div className={tableHeader}>
            <div className="table-row relative w-full">
              <div className={th.replace("px-3", "pl-3 pr-0")} />
              <div className={th}>
                <Info>Status</Info>
              </div>
              <div className={th}>
                <Info>Alert</Info>
              </div>
              <div className={th}>
                <Info>Watching</Info>
              </div>
              <div className={th}>Expires</div>
              <div className={th}>Last occurred</div>
              <div className={th}>Activity</div>
              <div className={th} />
            </div>
          </div>
          <div className="table-row-group relative">
            {rows.map((row, index) => {
              const status = STATUS[row.status];
              const area = AREA[row.area];
              return (
                <div key={row.name + row.status} className={tableRow}>
                  <div className={`${td} w-8 pl-3 pr-0 py-3`}>
                    {row.groupable && <span className={checkbox} />}
                  </div>
                  <div className={`${td} px-3 py-3`}>
                    <span className="flex items-center gap-1.5">
                      <span
                        className={`contrast-chip inline-flex items-center rounded px-2 py-0.5 text-xs font-medium ${status.className}`}
                      >
                        {status.label}
                      </span>
                    </span>
                  </div>
                  <div className={`${td} px-3 py-3 font-mono`}>
                    <span className="flex w-full items-center gap-1.5">{row.name}</span>
                  </div>
                  <div className={`${td} px-3 py-3`}>
                    <span className="inline-flex items-center gap-1.5 text-xs text-text-dimmed">
                      <area.icon className="size-3.5 shrink-0" />
                      {area.label}
                    </span>
                  </div>
                  <div className={`${td} px-3 py-3`}>–</div>
                  <div className={`${td} px-3 py-3`}>{row.last}</div>
                  <div className={`${td} px-3 py-1.5`}>
                    <Activity raised={row.raised} />
                  </div>
                  <div className={`${td} px-3 py-3`}>
                    <div
                      data-mark={index === 0 ? "row-menu" : undefined}
                      data-mark-badge={index === 0 ? "left" : undefined}
                      className="ml-auto flex size-6 items-center justify-center rounded-[3px] text-text-dimmed"
                    >
                      <I.EllipsisVerticalIcon className="size-5" />
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
