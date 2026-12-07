// The Access page's Tool confirmations list: the Alerts area with four of its six tools running
// without asking, then the next area's row. Drawn from source and a reference screenshot; the
// webapp files it mirrors are its `sources` in lib/dashboard-figures.ts.
import { Switch } from "./form-parts";
import * as I from "./icons";

const alertTools = [
  { title: "Activate Monitoring Alert", skip: true },
  { title: "Create Monitoring Alert", skip: true },
  { title: "Create Monitoring Alert Group", skip: true },
  { title: "Resolve Monitoring Alert", skip: false },
  { title: "Stop Monitoring Alert", skip: false },
  { title: "Update Monitoring Alert", skip: true },
];

// Table "dimmed/no-hover": rows with a divide, cells px-3 py-3 text-xs.
const row =
  "table-row relative w-full after:absolute after:bottom-0 after:left-3 after:right-0 after:h-px after:bg-grid-dimmed";
const areaRow =
  "table-row relative w-full after:absolute after:bottom-0 after:left-0 after:right-0 after:h-px after:bg-grid-dimmed";
const cell = "table-cell align-middle px-3 py-3 text-xs text-text-dimmed";

function AreaRow({ label, summary, mark }: { label: string; summary: string; mark?: string }) {
  return (
    <div className={areaRow}>
      <div className={`${cell} pl-0 text-sm font-medium text-text-bright`}>{label}</div>
      <div className={`${cell} pr-0 text-right`}>
        <div className="flex items-center justify-end gap-3">
          <span className="whitespace-nowrap">{summary}</span>
          <div data-mark={mark} data-mark-badge={mark ? "left" : undefined} className="flex">
            <Switch size="medium" warning />
          </div>
        </div>
      </div>
    </div>
  );
}

export function McpToolConfirmationsFigure() {
  return (
    <div className="h-full bg-background-dimmed px-6 pt-6">
      <div className="mx-auto max-w-[37.5rem] p-1">
        <div className="flex w-full items-end justify-between gap-8 border-b border-grid-dimmed pb-3">
          <div className="space-y-0.5">
            <div className="flex items-center gap-1.5 font-sans text-base leading-6 font-semibold tracking-tight text-text-bright">
              Tool confirmations
              <I.InformationCircleIcon className="size-3.5 text-text-dimmed" />
            </div>
            <div className="font-sans text-sm font-medium text-text-dimmed">
              Tools that make changes ask before they run. Turn a tool on to skip that step.
              Connections made with a personal access token always ask.
            </div>
          </div>
        </div>
        {/* Input variant medium with the search icon. */}
        <div className="mt-4 flex h-8 w-full items-center rounded border border-border-bright/50 bg-input-bg px-1 shadow-xs">
          <I.SearchIcon className="ml-1 size-4 text-text-dimmed" />
          <span className="px-1.5 text-sm leading-8 text-text-dimmed">Filter tools</span>
        </div>
        <div className="mt-3 table w-full border-t border-grid-dimmed">
          <div className="table-row-group relative">
            <AreaRow label="Alerts" summary="4 of 6 run without asking" mark="area" />
            {alertTools.map((tool, index) => (
              <div key={tool.title} className={row}>
                <div className={`${cell} w-full max-w-0`}>
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate">{tool.title}</span>
                  </div>
                </div>
                <div className={`${cell} pr-0 text-right`}>
                  <div className="flex items-center justify-end gap-3">
                    <span className="whitespace-nowrap">
                      {tool.skip ? "Runs without asking" : "Asks first"}
                    </span>
                    <div
                      data-mark={index === 0 ? "tool" : undefined}
                      data-mark-badge={index === 0 ? "left" : undefined}
                      className="flex"
                    >
                      <Switch size="medium" checked={tool.skip} warning />
                    </div>
                  </div>
                </div>
              </div>
            ))}
            <AreaRow label="Dashboards" summary="1 of 4 run without asking" />
          </div>
        </div>
      </div>
    </div>
  );
}
