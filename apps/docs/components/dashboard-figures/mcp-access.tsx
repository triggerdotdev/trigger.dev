// The organization Access page's MCP server section: Allow remote MCP access, then Member
// connections with one blocked and one allowed connection. Drawn from source and a reference
// screenshot; the webapp files it mirrors are its `sources` in lib/dashboard-figures.ts.
import type { ReactNode } from "react";
import { Button, tableHeader, tableRow, td, th } from "./chrome";
import { Switch } from "./form-parts";
import * as I from "./icons";

const header2 = "font-sans text-base leading-6 font-semibold tracking-tight text-text-bright";
const small = "font-sans text-sm font-medium text-text-dimmed";

function Info() {
  return <I.InformationCircleIcon className="size-3.5 text-text-dimmed" />;
}

/** SettingsHeader (h2): title and description over the divide. */
function SettingsHeader({
  title,
  description,
  className = "",
}: {
  title: ReactNode;
  description: string;
  className?: string;
}) {
  return (
    <div
      className={`flex w-full items-end justify-between gap-8 border-b border-grid-dimmed pb-3 ${className}`}
    >
      <div className="space-y-0.5">
        <div className={header2}>{title}</div>
        <div className={small}>{description}</div>
      </div>
    </div>
  );
}

const connections = [
  { name: "Sam Lee", email: "sam@example.com", since: "Nov 18, 2026", state: "Blocked" },
  { name: "Alex Rivera", email: "alex@example.com", since: "Nov 24, 2026", state: "Allowed" },
];

export function McpAccessFigure() {
  return (
    <div className="h-full bg-background-dimmed px-6 pt-6">
      <div className="mx-auto max-w-[37.5rem] p-1">
        <SettingsHeader
          title="MCP server"
          description="Control how members of this organization use the remote MCP server."
        />
        {/* AllowMcpRow: SettingsRow size sm, min-h-16. */}
        <div className="flex min-h-16 w-full items-center justify-between gap-8 border-b border-grid-dimmed py-3">
          <div className="flex-1 space-y-0.5">
            <span className="flex items-center gap-1 font-sans text-sm leading-tight text-text-bright">
              Allow remote MCP access
              <Info />
            </span>
          </div>
          <div data-mark="allow" className="flex flex-none items-center">
            <Switch size="medium" checked />
          </div>
        </div>
        <SettingsHeader
          className="mt-13"
          title="Member connections"
          description="AI tools connected by your members. Blocking a tool prevents it from making calls in this organization, even if reconnected."
        />
        <div className="table w-full">
          <div className={tableHeader}>
            <div className="table-row relative w-full">
              <div className={th}>Member</div>
              <div className={th}>Client</div>
              <div className={th}>State</div>
              <div className={th} />
            </div>
          </div>
          <div className="table-row-group relative">
            {connections.map((c) => (
              <div key={c.email} className={tableRow}>
                <div className={`${td} px-3 py-3`}>
                  <span className="flex flex-col">
                    <span>{c.name}</span>
                    <span className="text-xs text-text-dimmed">{c.email}</span>
                  </span>
                </div>
                <div className={`${td} px-3 py-3`}>
                  <span className="flex flex-col">
                    <span className="inline-flex min-w-0 items-center gap-1.5">
                      <span className="max-w-[16rem] truncate text-text-bright">Claude Code</span>
                      <Info />
                    </span>
                    <span className="text-xs text-text-dimmed">First connected {c.since}</span>
                  </span>
                </div>
                <div className={`${td} px-3 py-3`}>{c.state}</div>
                <div className={`${td} whitespace-nowrap px-3 py-3 text-right`}>
                  <div className="flex justify-end">
                    <Button variant="tertiary" mark={c.state === "Allowed" ? "block" : "unblock"}>
                      {c.state === "Allowed" ? "Block" : "Unblock"}
                    </Button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
