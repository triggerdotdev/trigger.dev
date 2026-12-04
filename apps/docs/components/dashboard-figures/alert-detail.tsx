// One alert's page, side menu cropped off: a Limits alert that raised and recovered. The chart with
// its threshold and raise marker, the Activity table, and the Details rail with Mark Alert As.
// Drawn from source and a reference screenshot; the webapp files it mirrors are its `sources` in
// lib/dashboard-figures.ts.
import { Maximize2 } from "lucide-react";
import type { ReactNode } from "react";
import { AskTriggerButton, PageHeader, tableHeader, tableRow, td, th } from "./chrome";
import { ResizableHandle } from "./detail-parts";
import * as I from "./icons";

const WARNING = "var(--color-warning)";
// SERIES_COLORS in AlertThresholdChart.tsx, in selection order.
const series = [
  { label: "Webhook endpoint", color: "#6c5ce7" },
  { label: "Webhook processing", color: "#6366F1" },
  { label: "Webhook ingress", color: "#EC4899" },
  { label: "API rate limit", color: "#10B981" },
];

// Seven days in 4-hour buckets; the endpoint limit spikes over the threshold once.
const POINTS = 43;
const SPIKE = 34;
const value = (s: number, i: number) =>
  s === 0 && i === SPIKE ? 95 : 2 + ((i * 7 + s * 5) % 6) * 0.9;

const W = 800;
const H = 200;
const left = 52;
const right = W - 110;
const top = 8;
const bottom = 165;
const max = 110;
const x = (i: number) => left + (i * (right - left)) / (POINTS - 1);
const y = (v: number) => bottom - (v / max) * (bottom - top);
const dayX = (d: number) => left + (d * (right - left)) / 7;

function ThresholdChart() {
  const tick = { fontSize: 11, fill: "var(--color-text-dimmed)" };
  return (
    <svg width={W} height={H} className="block">
      {[20, 60, 100].map((v) => (
        <g key={v}>
          <line
            x1={left}
            x2={right}
            y1={y(v)}
            y2={y(v)}
            stroke="var(--color-grid-bright)"
            strokeDasharray="3 3"
          />
          <text x={left - 14} y={y(v) + 4} textAnchor="end" {...tick}>
            {v}%
          </text>
        </g>
      ))}
      <line
        x1={left}
        x2={right}
        y1={y(80)}
        y2={y(80)}
        stroke="var(--color-border-brighter)"
        strokeDasharray="6 4"
      />
      <text x={right + 8} y={y(80) + 4} {...tick}>
        Threshold 80%
      </text>
      {series.map((s, k) => (
        <polyline
          key={s.label}
          fill="none"
          stroke={s.color}
          strokeWidth={1}
          points={Array.from({ length: POINTS }, (_, i) => `${x(i)},${y(value(k, i))}`).join(" ")}
        />
      ))}
      <polyline
        fill="none"
        stroke={WARNING}
        strokeWidth={1}
        points={[SPIKE - 1, SPIKE, SPIKE + 1].map((i) => `${x(i)},${y(value(0, i))}`).join(" ")}
      />
      {["Nov 13", "Nov 14", "Nov 15", "Nov 16", "Nov 17"].map((label, d) => (
        <text key={label} x={dayX(d)} y={bottom + 22} textAnchor="middle" {...tick}>
          {label}
        </text>
      ))}
      <text x={x(SPIKE)} y={bottom + 22} textAnchor="middle" fontSize={11} fill={WARNING}>
        ▲ raised Nov 18, 16:10
      </text>
    </svg>
  );
}

function LegendEntry({ color, children }: { color: string; children: ReactNode }) {
  return (
    <span className="flex items-center gap-1 text-xs font-normal text-text-dimmed">
      <span className="h-0.5 w-3 rounded-full" style={{ backgroundColor: color }} />
      {children}
    </span>
  );
}

/** primitives/PropertyTable.tsx: Item, Label and Value. */
function Property({
  label,
  gap,
  children,
}: {
  label: string;
  /** The items the sidebar gives className="gap-1". */
  gap?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={`flex flex-col text-sm ${gap ? "gap-1" : "gap-0"}`}>
      <div className="font-medium text-text-bright">{label}</div>
      <div className="text-text-dimmed">{children}</div>
    </div>
  );
}

/** IconCircleDotted (tabler), the Mark Alert As icon. */
function CircleDottedIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
    >
      <circle cx="12" cy="12" r="9" strokeDasharray="1.5 3" strokeLinecap="round" />
    </svg>
  );
}

const activity = [
  {
    at: "Nov 18, 2026, 4:16:30 PM",
    level: "INFO",
    levelClass: "text-pending bg-pending/10 border-pending/20",
    event: "Recovered",
  },
  {
    at: "Nov 18, 2026, 4:10:30 PM",
    level: "ERROR",
    levelClass: "text-error bg-error/10 border-error/20",
    event: "Raised",
  },
];

export function AlertDetailFigure() {
  return (
    <div className="flex h-full flex-col bg-background-dimmed">
      <PageHeader title="Any of 5 limits" crumbs={["Alerts"]}>
        <AskTriggerButton />
      </PageHeader>
      <div className="flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
          {/* DetailChartBlock */}
          <div className="flex flex-col gap-3 border-b border-grid-bright bg-background-bright py-2 pl-2 pr-4">
            <div className="flex items-center gap-2">
              <div className="flex items-center h-6 bg-secondary rounded pl-1.5 gap-1.5 text-xs shadow-xs text-text-bright border border-border-bright/50 pr-2">
                <I.CalendarIcon className="size-4" />
                <span>
                  Occurred: <span className="text-text-dimmed">7 days</span>
                </span>
              </div>
            </div>
            {/* PreviewChartCard: title, info, legend; the groups picker and Maximize. */}
            <div className="flex items-start justify-between pl-1">
              <span className="flex flex-col gap-1">
                <span className="flex items-center gap-1 text-sm font-medium text-text-bright">
                  Watch all limits
                  <I.InformationCircleIcon className="size-3.5 text-text-dimmed" />
                </span>
                <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <LegendEntry color={WARNING}>Above threshold</LegendEntry>
                  {series.slice(0, 3).map((s) => (
                    <LegendEntry key={s.label} color={s.color}>
                      {s.label}
                    </LegendEntry>
                  ))}
                  <span className="rounded-sm bg-background-hover px-1.5 text-xs font-normal text-text-dimmed">
                    See all
                  </span>
                </span>
              </span>
              <div className="flex items-center gap-1">
                <div className="flex h-6 items-center rounded-[3px] bg-tertiary px-2.5 text-xs text-text-bright">
                  Limits 4/4
                </div>
                <div className="flex size-6 items-center justify-center text-text-dimmed">
                  <Maximize2 className="size-3.5" />
                </div>
              </div>
            </div>
            <div className="pr-2">
              <ThresholdChart />
            </div>
          </div>
          {/* ActivityPanel */}
          <div className="flex flex-col gap-1">
            <div className="pl-3 pr-2 pt-1">
              <div className="mb-1 mt-2 font-sans text-sm leading-5 font-semibold text-text-bright">
                Activity
              </div>
            </div>
            <div className="table w-full">
              <div className={tableHeader}>
                <div className="table-row relative w-full">
                  <div className={`${th} whitespace-nowrap`}>Time</div>
                  <div className={th}>
                    <div className="flex items-center gap-1">
                      Level
                      <I.InformationCircleIcon className="size-3.5 text-text-dimmed" />
                    </div>
                  </div>
                  <div className={`${th} w-full`}>Event</div>
                </div>
              </div>
              <div className="table-row-group relative">
                {activity.map((row) => (
                  <div key={row.event} className={tableRow}>
                    <div className={`${td} whitespace-nowrap px-3 py-3 tabular-nums`}>{row.at}</div>
                    <div className={`${td} px-3 py-3`}>
                      <span
                        className={`inline-flex items-center rounded border px-1 py-0.5 text-xxs font-medium uppercase tracking-wider ${row.levelClass}`}
                      >
                        {row.level}
                      </span>
                    </div>
                    <div className={`${td} px-3 py-3 text-text-bright`}>{row.event}</div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
        <ResizableHandle />
        {/* AlertDetailSidebar */}
        <div className="flex w-[380px] shrink-0 flex-col bg-background-bright">
          <div className="flex items-center justify-between gap-2 border-b border-grid-dimmed px-3 py-2">
            <div className="font-sans text-base leading-6 font-semibold tracking-tight text-text-bright">
              Details
            </div>
            <div className="flex size-6 items-center justify-center text-text-dimmed">
              <I.EllipsisVerticalIcon className="size-5" />
            </div>
          </div>
          <div className="flex flex-col gap-y-3 px-3 py-3">
            <Property label="Alert status" gap>
              <div className="flex items-center justify-between gap-1.5">
                <span className="inline-flex items-center rounded px-2 py-0.5 text-xs font-medium bg-error/10 text-error">
                  Needs attention
                </span>
                {/* MarkAsDropdown: PopoverArrowTrigger variant primary. */}
                <div
                  data-mark="mark-as"
                  data-mark-badge="below"
                  className="flex h-6 items-center gap-1 rounded pl-2 pr-1 bg-indigo-600 border border-indigo-500 text-white"
                >
                  <span className="flex items-center text-xs text-white">
                    <CircleDottedIcon className="-ml-1 mr-1 size-3.5 text-white" />
                    Mark Alert As
                  </span>
                  <I.DropdownIcon className="size-4 min-w-4 text-white" />
                </div>
              </div>
            </Property>
            <Property label="Condition" gap>
              <div className="rounded-md border border-grid-bright bg-background-dimmed px-3 py-2.5 font-mono text-xs text-text-bright">
                Any of 5 limits
              </div>
            </Property>
            <Property label="Scope">
              <span className="mr-1 text-text-dimmed">Production ·</span>
              <span>
                Limits · API rate limit, Webhook processing, Webhook ingress, Webhook endpoint,
                Webhook waiters
              </span>
            </Property>
            <Property label="ID">
              <span className="font-mono text-xs">alert_sample123456789012345</span>
            </Property>
            <Property label="Current" gap>
              Condition not met · less than a minute ago
            </Property>
            <Property label="Raised">
              <span className="tabular-nums">1</span>
            </Property>
            <Property label="First event">2 days ago</Property>
            <Property label="Last event">2 days ago</Property>
            <Property label="Behavior">Recurring</Property>
            <Property label="Notify" gap>
              <div className="flex flex-wrap gap-1.5">
                <span className="grid place-items-center border border-border-bright rounded-sm px-1 h-5 text-xs bg-background-bright text-blue-500 whitespace-nowrap">
                  Slack message to #alerts
                </span>
              </div>
            </Property>
          </div>
        </div>
      </div>
    </div>
  );
}
