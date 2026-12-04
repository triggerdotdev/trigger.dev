// The Legacy alerts page, side menu cropped off: one row per channel and legacy alert type, with
// Replace with new Alert on Task run failure rows and Coming soon on the others. Drawn from source
// and a reference screenshot; the webapp files it mirrors are its `sources` in
// lib/dashboard-figures.ts.
import { AskTriggerButton, PageHeader, tableHeader, tableRow, td, th } from "./chrome";
import * as I from "./icons";

type Row = {
  channel: string;
  kind: "Email" | "Slack" | "Webhook";
  alert: string;
  envs: string;
  replace: boolean;
};

// legacySubscriptions order: replaceable rows first, then by channel name.
const rows: Row[] = [
  {
    channel: "On-call email",
    kind: "Email",
    alert: "Task run failure",
    envs: "production, staging",
    replace: true,
  },
  {
    channel: "Ops webhook",
    kind: "Webhook",
    alert: "Task run failure",
    envs: "production",
    replace: true,
  },
  {
    channel: "Attempt failures",
    kind: "Slack",
    alert: "Task attempt failure",
    envs: "production, staging",
    replace: false,
  },
  {
    channel: "Deploys email",
    kind: "Email",
    alert: "Deployment failure",
    envs: "production",
    replace: false,
  },
  {
    channel: "Deploys email",
    kind: "Email",
    alert: "Deployment success",
    envs: "production",
    replace: false,
  },
  {
    channel: "Ops webhook",
    kind: "Webhook",
    alert: "Deployment failure",
    envs: "production",
    replace: false,
  },
  {
    channel: "Ops webhook",
    kind: "Webhook",
    alert: "Deployment success",
    envs: "production",
    replace: false,
  },
];

export function AlertsLegacyFigure() {
  return (
    <div className="h-full bg-background-dimmed">
      <PageHeader title="Legacy alerts" crumbs={["Alerts"]}>
        <AskTriggerButton />
      </PageHeader>
      <div className="whitespace-nowrap">
        <div className="table w-full">
          <div className={tableHeader}>
            <div className="table-row relative w-full">
              <div className={th}>Channel</div>
              <div className={th}>Alert</div>
              <div className={th}>Environments</div>
              <div className={th} />
              <div className={th} />
            </div>
          </div>
          <div className="table-row-group relative">
            {rows.map((row, index) => {
              const firstOfKind = rows.findIndex((r) => r.replace === row.replace) === index;
              return (
                <div key={row.channel + row.alert} className={tableRow}>
                  <div className={`${td} px-3 py-3`}>
                    <span className="flex min-w-0 flex-col gap-0.5">
                      <span className="truncate text-text-bright">{row.channel}</span>
                      <span className="truncate text-xs text-text-dimmed">{row.kind}</span>
                    </span>
                  </div>
                  <div className={`${td} px-3 py-3`}>{row.alert}</div>
                  <div className={`${td} px-3 py-3`}>{row.envs}</div>
                  <div className={`${td} px-3 py-1.5`}>
                    {row.replace ? (
                      <AskTriggerButton
                        mark={firstOfKind ? "replace" : undefined}
                        markBadge={firstOfKind ? "left" : undefined}
                      >
                        Replace with new Alert
                      </AskTriggerButton>
                    ) : (
                      <span
                        data-mark={firstOfKind ? "coming-soon" : undefined}
                        data-mark-badge={firstOfKind ? "left" : undefined}
                        className="contrast-chip inline-flex items-center whitespace-nowrap rounded bg-blue-500/10 px-2 py-0.5 text-xs font-medium text-blue-400"
                      >
                        Coming soon
                      </span>
                    )}
                  </div>
                  <div className={`${td} w-10 pl-2 pr-3 py-3`}>
                    <div className="ml-auto flex size-6 items-center justify-center rounded-[3px] text-text-dimmed">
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
