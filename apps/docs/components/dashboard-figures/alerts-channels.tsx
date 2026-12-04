// The Channels dialog opened from the Alerts page: one Slack and one email channel, Add channel and
// the usage footer. Drawn from source and a reference screenshot; the webapp files it mirrors are
// its `sources` in lib/dashboard-figures.ts.
import { BellAlertIcon, EnvelopeIcon } from "@heroicons/react/20/solid";
import type { ReactNode } from "react";
import { Button, envs, tableRow, td, type Env } from "./chrome";
import { DialogClose } from "./form-parts";
import * as I from "./icons";

/** Slack's four-colour mark, as `@trigger.dev/companyicons` SlackIcon draws it. */
function SlackIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24">
      <path
        fill="#E01E5A"
        d="M5.042 15.165a2.528 2.528 0 0 1-2.52 2.523A2.528 2.528 0 0 1 0 15.165a2.527 2.527 0 0 1 2.522-2.52h2.52v2.52zM6.313 15.165a2.527 2.527 0 0 1 2.521-2.52 2.527 2.527 0 0 1 2.521 2.52v6.313A2.528 2.528 0 0 1 8.834 24a2.528 2.528 0 0 1-2.521-2.522v-6.313z"
      />
      <path
        fill="#36C5F0"
        d="M8.834 5.042a2.528 2.528 0 0 1-2.521-2.52A2.528 2.528 0 0 1 8.834 0a2.528 2.528 0 0 1 2.521 2.522v2.52H8.834zM8.834 6.313a2.528 2.528 0 0 1 2.521 2.521 2.528 2.528 0 0 1-2.521 2.521H2.522A2.528 2.528 0 0 1 0 8.834a2.528 2.528 0 0 1 2.522-2.521h6.312z"
      />
      <path
        fill="#2EB67D"
        d="M18.956 8.834a2.528 2.528 0 0 1 2.522-2.521A2.528 2.528 0 0 1 24 8.834a2.528 2.528 0 0 1-2.522 2.521h-2.522V8.834zM17.688 8.834a2.528 2.528 0 0 1-2.523 2.521 2.527 2.527 0 0 1-2.52-2.521V2.522A2.527 2.527 0 0 1 15.165 0a2.528 2.528 0 0 1 2.523 2.522v6.312z"
      />
      <path
        fill="#ECB22E"
        d="M15.165 18.956a2.528 2.528 0 0 1 2.523 2.522A2.528 2.528 0 0 1 15.165 24a2.527 2.527 0 0 1-2.52-2.522v-2.522h2.52zM15.165 17.688a2.527 2.527 0 0 1-2.52-2.523 2.526 2.526 0 0 1 2.52-2.52h6.313A2.527 2.527 0 0 1 24 15.165a2.528 2.528 0 0 1-2.522 2.523h-6.313z"
      />
    </svg>
  );
}

// A new channel covers every environment type, in RuntimeEnvironmentType order.
const allEnvs: Env[] = ["prod", "staging", "dev", "preview"];

const channels: { icon: ReactNode; label: string; description: string; envs: Env[] }[] = [
  { icon: <SlackIcon className="size-5" />, label: "Slack", description: "#alerts", envs: allEnvs },
  {
    icon: <EnvelopeIcon className="size-5 text-text-dimmed" />,
    label: "Email",
    description: "sam@example.com",
    envs: allEnvs,
  },
];

/** DetailCell.tsx (small): an icon in a box, then the label over the description. */
function DetailCell({
  icon,
  label,
  description,
}: {
  icon: ReactNode;
  label: string;
  description: string;
}) {
  return (
    <div className="flex h-auto w-full items-center gap-3 rounded-md p-1 pr-3">
      <div className="grid h-9 w-9 place-content-center rounded-sm border border-grid-dimmed bg-background-dimmed flex-none">
        {icon}
      </div>
      <div className="flex flex-1 flex-col">
        <div className="font-sans text-sm font-medium text-text-dimmed flex-1 text-left m-0 leading-[1.1rem]">
          {label}
        </div>
        <div className="font-sans text-xs font-medium flex-1 text-left text-text-dimmed m-0">
          {description}
        </div>
      </div>
    </div>
  );
}

export function AlertsChannelsFigure() {
  return (
    <div className="h-full bg-background-dimmed">
      {/* DialogContent, p-0 sm:max-w-3xl. */}
      <div className="relative flex h-full flex-col rounded-lg border bg-background-dimmed shadow-lg">
        <div className="px-4 pt-4 pb-3 font-medium text-text-bright">Channels</div>
        <div className="absolute left-0 top-11 h-px w-full bg-grid-bright" />
        <DialogClose />
        <div className="mt-2 flex-1">
          <div className="table w-full">
            <div className="table-row-group relative">
              {channels.map((channel, index) => (
                <div key={channel.label} className={tableRow}>
                  <div className={`${td} min-w-0 py-1 px-3`}>
                    <DetailCell
                      icon={channel.icon}
                      label={channel.label}
                      description={channel.description}
                    />
                  </div>
                  <div className={`${td} w-px whitespace-nowrap px-3 py-3`}>
                    <div className="flex items-center gap-1 text-xs text-success">
                      <BellAlertIcon className="size-4" />
                      Enabled
                    </div>
                  </div>
                  <div className={`${td} w-px whitespace-nowrap px-3 py-3`}>
                    <div className="flex items-center gap-1.5 whitespace-nowrap text-xs text-text-dimmed">
                      <span className="flex items-center gap-0.5">
                        {channel.envs.map((env) => {
                          const e = envs[env];
                          return <e.icon key={env} className={`size-4.5 shrink-0 ${e.text}`} />;
                        })}
                      </span>
                      <span>{channel.envs.length} environments</span>
                      <I.ChevronDownIcon className="size-4 text-text-dimmed" />
                    </div>
                  </div>
                  <div className={`${td} w-10 pl-2 pr-3 py-3`}>
                    <div
                      data-mark={index === 0 ? "row-menu" : undefined}
                      data-mark-badge={index === 0 ? "left" : undefined}
                      className="flex size-6 items-center justify-center rounded-[3px] text-text-dimmed"
                    >
                      <I.EllipsisVerticalIcon className="size-5" />
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
          <div className="border-t border-grid-bright p-4">
            <Button icon={I.PlusIcon} mark="add-channel">
              Add channel
            </Button>
          </div>
        </div>
        <div className="flex h-fit w-full items-center gap-4 rounded-b-lg border-t border-grid-bright bg-background-bright p-[0.86rem] pl-4">
          <div className="size-6">
            <svg className="h-full w-full -rotate-90 overflow-visible">
              <circle
                className="fill-none stroke-grid-bright"
                strokeWidth="4"
                r="10"
                cx="12"
                cy="12"
              />
              <circle
                className="fill-none stroke-success"
                strokeWidth="4"
                r="10"
                cx="12"
                cy="12"
                strokeDasharray="0 62.8"
                strokeDashoffset="0"
                strokeLinecap="round"
              />
            </svg>
          </div>
          <div className="flex w-full items-center justify-between gap-6">
            <div className="font-sans text-sm leading-5 font-semibold text-text-bright">
              You've used 2 alerts.
            </div>
            <Button>Upgrade</Button>
          </div>
        </div>
      </div>
    </div>
  );
}
