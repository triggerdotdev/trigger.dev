import { ArrowPathIcon } from "@heroicons/react/20/solid";
import { Link } from "@remix-run/react";
import { SimpleTooltip } from "~/components/primitives/Tooltip";
import { useEnvironment } from "~/hooks/useEnvironment";
import { useOrganization } from "~/hooks/useOrganizations";
import { useProject } from "~/hooks/useProject";
import type { LatestReplay } from "~/presenters/v3/NextRunListPresenter.server";
import { cn } from "~/utils/cn";
import { v3RunPath } from "~/utils/pathBuilder";
import { TaskRunStatusCombo, TaskRunStatusIcon } from "./TaskRunStatus";

const ICON_SIZE = "size-3.5";
// The spinner's thick ring reads larger than the other status icons, so it renders smaller
// inside a box of the same size, keeping every badge the same height.
const EXECUTING_ICON_SIZE = "size-[11px]";

/** Links a run in the runs list to its latest replay, showing that replay's status. */
export function ReplayedBadge({ replay }: { replay: LatestReplay }) {
  const organization = useOrganization();
  const project = useProject();
  const environment = useEnvironment();

  return (
    <SimpleTooltip
      asChild
      tabbable
      disableHoverableContent
      button={
        <Link
          to={v3RunPath(organization, project, environment, replay)}
          aria-label={`Replayed as ${replay.friendlyId}`}
          className="flex items-center gap-0.5 rounded-full border border-grid-bright p-0.5 text-text-dimmed transition hover:border-charcoal-550 hover:text-text-bright focus-custom"
        >
          <ArrowPathIcon className="size-3" />
          <span className={cn("flex items-center justify-center", ICON_SIZE)}>
            <TaskRunStatusIcon
              status={replay.status}
              className={replay.status === "EXECUTING" ? EXECUTING_ICON_SIZE : ICON_SIZE}
            />
          </span>
        </Link>
      }
      content={
        <div className="flex flex-col gap-1">
          <span className="text-text-dimmed">Latest replay:</span>
          <span className="flex items-center gap-2">
            <span className="font-mono text-text-bright">{replay.friendlyId}</span>
            <TaskRunStatusCombo status={replay.status} />
          </span>
        </div>
      }
    />
  );
}
