// The account's Personal Access Tokens page with one token and one MCP connection that an
// organization has blocked. Drawn from source and a reference screenshot; the webapp files it
// mirrors are its `sources` in lib/dashboard-figures.ts.
import { ExclamationTriangleIcon } from "@heroicons/react/20/solid";
import { Button, PageHeader, tableHeader, tableRow, td, th } from "./chrome";
import * as I from "./icons";

const rows = [
  {
    name: "cli",
    token: "tr_pat_xxxx••••••••••••••••••xxx",
    mcp: false,
    created: "Nov 9, 2026, 6:32:20 PM",
    accessed: "Dec 2, 2026, 9:22:49 AM",
    expires: "Never",
  },
  {
    name: "Claude Code (MCP)",
    token: "tr_pat_yyyy••••••••••••••••••yyy",
    mcp: true,
    created: "Nov 18, 2026, 4:21:29 PM",
    accessed: "Dec 2, 2026, 11:05:12 AM",
    expires: "Feb 16, 2027, 4:21:29 PM",
  },
];

export function McpAccountTokensFigure() {
  return (
    <div className="h-full bg-background-dimmed">
      <PageHeader title="Personal Access Tokens">
        <Button variant="docs" icon={I.BookIcon}>
          Personal Access Token docs
        </Button>
        <Button variant="primary">Create new token…</Button>
      </PageHeader>
      <div className="whitespace-nowrap">
        <div className="table w-full">
          <div className={tableHeader}>
            <div className="table-row relative w-full">
              <div className={th}>Name</div>
              <div className={th}>Token</div>
              <div className={th}>Connection type</div>
              <div className={th}>
                <div className="flex items-center gap-1">
                  Maximum role
                  <I.InformationCircleIcon className="size-3.5 text-text-dimmed" />
                </div>
              </div>
              <div className={th}>Created</div>
              <div className={th}>Last accessed</div>
              <div className={th}>Expires</div>
              <div className={th} />
            </div>
          </div>
          <div className="table-row-group relative">
            {rows.map((row) => (
              <div key={row.name} className={tableRow}>
                <div className={`${td} px-3 py-3`}>
                  <span className="inline-flex items-center gap-1.5">
                    {row.name}
                    {row.mcp && (
                      <span data-mark="blocked" className="flex">
                        <ExclamationTriangleIcon className="size-3.5 shrink-0 text-warning" />
                      </span>
                    )}
                  </span>
                </div>
                <div className={`${td} px-3 py-3`}>{row.token}</div>
                <div className={`${td} px-3 py-3`}>
                  {row.mcp ? (
                    <span className="inline-grid">
                      <span className="grid place-items-center border border-border-bright rounded-sm px-1 h-4 text-xxs bg-background-bright text-blue-500 whitespace-nowrap">
                        MCP
                      </span>
                    </span>
                  ) : (
                    <span className="text-text-dimmed">-</span>
                  )}
                </div>
                <div className={`${td} px-3 py-3`}>-</div>
                <div className={`${td} px-3 py-3`}>{row.created}</div>
                <div className={`${td} px-3 py-3`}>{row.accessed}</div>
                <div className={`${td} px-3 py-3`}>{row.expires}</div>
                <div className={`${td} w-10 p-1`}>
                  <div
                    data-mark={row.mcp ? "revoke" : undefined}
                    data-mark-badge={row.mcp ? "left" : undefined}
                    className="flex size-6 items-center justify-center rounded-sm p-1 text-error"
                  >
                    <I.TrashIcon className="size-3" />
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
