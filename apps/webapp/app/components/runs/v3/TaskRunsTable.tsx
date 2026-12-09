import { VersionLabel } from "~/components/versions/VersionLabel";
import {
  ArrowPathIcon,
  ArrowRightIcon,
  ClockIcon,
  CpuChipIcon,
  NoSymbolIcon,
  RectangleStackIcon,
} from "@heroicons/react/20/solid";
import { BookOpenIcon, CheckIcon } from "@heroicons/react/24/solid";
import { useLocation } from "@remix-run/react";
import { formatDuration, formatDurationMilliseconds } from "@trigger.dev/core/v3";
import { Fragment, useCallback, useMemo, useRef } from "react";
import { TasksIcon } from "~/assets/icons/TasksIcon";
import { MachineLabelCombo } from "~/components/MachineLabelCombo";
import { MachineTooltipInfo } from "~/components/MachineTooltipInfo";
import { Badge } from "~/components/primitives/Badge";
import { Button, LinkButton } from "~/components/primitives/Buttons";
import { Checkbox } from "~/components/primitives/Checkbox";
import { Dialog, DialogTrigger } from "~/components/primitives/Dialog";
import { Header3 } from "~/components/primitives/Headers";
import { PopoverMenuItem } from "~/components/primitives/Popover";
import { useSelectedItems } from "~/components/primitives/SelectedItemsProvider";
import { SimpleTooltip } from "~/components/primitives/Tooltip";
import { TruncatedCopyableValue } from "~/components/primitives/TruncatedCopyableValue";
import { useEnvironment } from "~/hooks/useEnvironment";
import { EnvironmentIcon, environmentFullTitle } from "~/components/environments/EnvironmentLabel";
import { useRegions } from "~/hooks/useRegions";
import { useFeatures } from "~/hooks/useFeatures";
import { useOrganization } from "~/hooks/useOrganizations";
import { useProject } from "~/hooks/useProject";
import {
  type NextRunListAppliedFilters,
  type NextRunListItem,
} from "~/presenters/v3/NextRunListPresenter.server";
import { formatCurrencyAccurate } from "~/utils/numberFormatter";
import { docsPath, v3RunSpanPath } from "~/utils/pathBuilder";
import { DateTime } from "../../primitives/DateTime";
import { Paragraph } from "../../primitives/Paragraph";
import { Spinner } from "../../primitives/Spinner";
import {
  Table,
  TableBlankRow,
  TableBody,
  TableCell,
  TableCellMenu,
  TableHeader,
  TableHeaderCell,
  TableRow,
  type TableVariant,
} from "../../primitives/Table";
import { CancelRunDialog } from "./CancelRunDialog";
import { RegionLabel } from "./RegionLabel";
import { LiveTimer } from "./LiveTimer";
import { ReplayRunDialog } from "./ReplayRunDialog";
import { RunTag } from "./RunTag";
import {
  descriptionForTaskRunStatus,
  filterableTaskRunStatuses,
  TaskRunStatusCombo,
} from "./TaskRunStatus";
import { RunStatusCellTooltip } from "./RunStatusCellTooltip";
import { ReplayedBadge } from "./ReplayedBadge";
import { TaskTriggerSourceIcon } from "./TaskTriggerSource";
import { useOptimisticLocation } from "~/hooks/useOptimisticLocation";
import { useSearchParams } from "~/hooks/useSearchParam";
import type { TaskTriggerSource } from "@trigger.dev/database";
import { BlankState, NoRuns } from "./TaskRunsTableBlankState";
import { useLoaderDisconnected } from "~/hooks/useLoaderDisconnected";
import { SmartColumnIcon } from "~/assets/icons/SmartColumnIcon";
import {
  parseColumnParams,
  resolveColumnLayout,
  visibleSmartSources,
  type ResolvedColumn,
  type RunColumnRuntime,
  type SmartColumnDef,
  type SmartColumnSource,
} from "./runColumns";
import { extractSmartValue, parseSource, type ParsedSource } from "./smartColumnData";
import { isNumericSmartDisplay, SmartCellContent } from "./smartColumnCell";

type RunsTableProps = {
  total: number;
  hasFilters: boolean;
  filters: NextRunListAppliedFilters;
  showJob?: boolean;
  runs: NextRunListItem[];
  rootOnlyDefault?: boolean;
  isLoading?: boolean;
  allowSelection?: boolean;
  variant?: TableVariant;
  disableAdjacentRows?: boolean;
  additionalTableState?: Record<string, string>;
  showTopBorder?: boolean;
  stickyHeader?: boolean;
  childrenStatusesBasePath?: string;
  /**
   * Whether URL-driven smart columns render here. Default true; embedded run
   * tables whose loader does not hydrate payload/metadata/output (schedule
   * inspector, waitpoint, webhook) pass false so they never show a column they
   * cannot fill.
   */
  enableSmartColumns?: boolean;
  /**
   * Adds a narrow "Env" column first: the run's environment icon, with this verb before the
   * environment's name on hover (e.g. "Replayed in" gives "Replayed in Staging").
   */
  environmentColumnVerb?: string;
  /**
   * Display-only write:runs flags from the caller's loader. Default true so
   * callers that don't pass them (and OSS, where the ability is permissive)
   * keep the controls enabled. The cancel/replay action routes enforce
   * write:runs regardless.
   */
  canCancelRuns?: boolean;
  canReplayRuns?: boolean;
  /** The empty state offers to rerun the filters over a wider period (the main runs list). */
  canWidenPeriod?: boolean;
  /** Columns a page adds after Status, e.g. a buffered task's item count and buffer key. */
  extraColumns?: RunsTableExtraColumn[];
};

export type RunsTableExtraColumn = {
  id: string;
  header: React.ReactNode;
  cell: (run: NextRunListItem, path: string) => React.ReactNode;
};

type CellRenderContext = {
  run: NextRunListItem;
  path: string;
  regionByMasterQueue: Map<string, { name: string }>;
  childrenStatusesBasePath?: string;
  sources: Partial<Record<SmartColumnSource, ParsedSource>>;
};

type StandardColumnRenderer = {
  header: React.ReactNode;
  cell: (ctx: CellRenderContext) => React.ReactNode;
  /** Cells/header this column occupies (Duration renders three). */
  span: number;
};

const STANDARD_RENDERERS: Record<string, StandardColumnRenderer> = {
  id: {
    span: 1,
    header: <TableHeaderCell>ID</TableHeaderCell>,
    cell: ({ run, path }) => (
      <TableCell to={path} isTabbableCell>
        <TruncatedCopyableValue value={run.friendlyId} />
      </TableCell>
    ),
  },
  task: {
    span: 1,
    header: <TableHeaderCell>Task</TableHeaderCell>,
    cell: ({ run, path }) => (
      <TableCell to={path}>
        <span className="flex items-center gap-x-1">
          <TaskTriggerSourceIcon
            source={run.taskKind as TaskTriggerSource}
            className="size-3.5 flex-none"
          />
          {run.taskIdentifier}
          {run.rootTaskRunId === null ? <Badge variant="extra-small">Root</Badge> : null}
        </span>
      </TableCell>
    ),
  },
  ver: {
    span: 1,
    header: <TableHeaderCell>Version</TableHeaderCell>,
    // No row link on this cell: the label opens its own popover.
    cell: ({ run, path }) =>
      run.version ? (
        <TableCell to={path}>
          <VersionLabel version={run.version} environment={run.environment} openOnHover />
        </TableCell>
      ) : (
        <TableCell to={path}>–</TableCell>
      ),
  },
  status: {
    span: 1,
    header: (
      <TableHeaderCell
        disableTooltipHoverableContent
        tooltip={
          <div className="flex flex-col divide-y divide-grid-dimmed">
            {filterableTaskRunStatuses.map((status) => (
              <div
                key={status}
                className="grid grid-cols-[8rem_1fr] gap-x-2 py-2 first:pt-1 last:pb-1"
              >
                <div className="mb-0.5 flex items-center gap-1.5 whitespace-nowrap">
                  <TaskRunStatusCombo status={status} />
                </div>
                <Paragraph variant="extra-small" className="text-wrap! text-text-dimmed">
                  {descriptionForTaskRunStatus(status)}
                </Paragraph>
              </div>
            ))}
          </div>
        }
      >
        Status
      </TableHeaderCell>
    ),
    cell: ({ run, path, childrenStatusesBasePath }) => (
      <TableCell
        to={path}
        trailingContent={run.latestReplay ? <ReplayedBadge replay={run.latestReplay} /> : undefined}
      >
        {run.rootTaskRunId === null && childrenStatusesBasePath ? (
          <RunStatusCellTooltip
            friendlyId={run.friendlyId}
            status={run.status}
            hasFinished={run.hasFinished}
            childrenStatusesBasePath={childrenStatusesBasePath}
          />
        ) : (
          <SimpleTooltip
            content={descriptionForTaskRunStatus(run.status)}
            disableHoverableContent
            button={<TaskRunStatusCombo status={run.status} />}
          />
        )}
      </TableCell>
    ),
  },
  started: {
    span: 1,
    header: <TableHeaderCell>Started</TableHeaderCell>,
    cell: ({ run, path }) => (
      <TableCell to={path}>{run.startedAt ? <DateTime date={run.startedAt} /> : "–"}</TableCell>
    ),
  },
  dur: {
    span: 3,
    header: (
      <TableHeaderCell
        colSpan={3}
        disableTooltipHoverableContent
        tooltip={
          <div className="flex max-w-xs flex-col gap-4 p-1">
            <div>
              <div className="mb-0.5 flex items-center gap-1.5">
                <RectangleStackIcon className="size-4 text-text-dimmed" />
                <Header3>Queued duration</Header3>
              </div>
              <Paragraph variant="small" className="text-wrap! text-text-dimmed">
                The amount of time from when the run was created to it starting to run.
              </Paragraph>
            </div>
            <div>
              <div className="mb-0.5 flex items-center gap-1.5">
                <ClockIcon className="size-4 text-blue-500" /> <Header3>Run duration</Header3>
              </div>
              <Paragraph variant="small" className="text-wrap! text-text-dimmed">
                The total amount of time from the run starting to it finishing. This includes all
                time spent waiting.
              </Paragraph>
            </div>
            <div>
              <div className="mb-0.5 flex items-center gap-1.5">
                <CpuChipIcon className="size-4 text-success" />
                <Header3>Compute duration</Header3>
              </div>
              <Paragraph variant="small" className="text-wrap! text-text-dimmed">
                The amount of compute time used in the run. This does not include time spent
                waiting.
              </Paragraph>
            </div>
          </div>
        }
      >
        Duration
      </TableHeaderCell>
    ),
    cell: ({ run, path }) => (
      <>
        <TableCell to={path} className="w-[1%]" actionClassName="pr-0 tabular-nums">
          <div className="flex items-center gap-1">
            <RectangleStackIcon className="size-4 text-text-dimmed" />
            {run.isPending ? (
              "–"
            ) : run.startedAt ? (
              formatDuration(new Date(run.triggeredAt), new Date(run.startedAt), {
                style: "short",
              })
            ) : run.isCancellable ? (
              <LiveTimer startTime={new Date(run.triggeredAt)} />
            ) : (
              formatDuration(new Date(run.triggeredAt), new Date(run.updatedAt), {
                style: "short",
              })
            )}
          </div>
        </TableCell>
        <TableCell to={path} className="w-[1%]" actionClassName="px-4 tabular-nums">
          <div className="flex items-center gap-1">
            <ClockIcon className="size-4 text-blue-500" />
            {run.startedAt && run.finishedAt ? (
              formatDuration(new Date(run.startedAt), new Date(run.finishedAt), {
                style: "short",
              })
            ) : run.startedAt ? (
              <LiveTimer startTime={new Date(run.startedAt)} />
            ) : (
              "–"
            )}
          </div>
        </TableCell>
        <TableCell to={path} actionClassName="pl-0 tabular-nums">
          <div className="flex items-center gap-1">
            <CpuChipIcon className="size-4 text-success" />
            {run.usageDurationMs > 0
              ? formatDurationMilliseconds(run.usageDurationMs, {
                  style: "short",
                })
              : "–"}
          </div>
        </TableCell>
      </>
    ),
  },
  compute: {
    span: 1,
    header: <TableHeaderCell>Compute</TableHeaderCell>,
    cell: ({ run, path }) => (
      <TableCell to={path} className="tabular-nums">
        {run.costInCents > 0
          ? formatCurrencyAccurate((run.costInCents + run.baseCostInCents) / 100)
          : "–"}
      </TableCell>
    ),
  },
  machine: {
    span: 1,
    header: (
      <TableHeaderCell
        className="pl-4"
        tooltip={<MachineTooltipInfo />}
        disableTooltipHoverableContent={false}
      >
        Machine
      </TableHeaderCell>
    ),
    cell: ({ run, path }) => (
      <TableCell to={path}>
        <MachineLabelCombo preset={run.machinePreset} />
      </TableCell>
    ),
  },
  queue: {
    span: 1,
    header: <TableHeaderCell>Queue</TableHeaderCell>,
    cell: ({ run, path }) => (
      <TableCell to={path}>
        {run.queue.type === "task" ? (
          <SimpleTooltip
            buttonClassName="w-fit"
            button={
              <span className="flex items-center gap-1">
                <TasksIcon className="size-[1.125rem] text-blue-500" />
                <span>{run.queue.name}</span>
              </span>
            }
            content={`This queue was automatically created from your "${run.queue.name}" task`}
            disableHoverableContent
          />
        ) : (
          <SimpleTooltip
            buttonClassName="w-fit"
            button={
              <span className="flex items-center gap-1">
                <RectangleStackIcon className="size-[1.125rem] text-purple-500" />
                <span>{run.queue.name}</span>
              </span>
            }
            content={`This is a custom queue you added in your code.`}
            disableHoverableContent
          />
        )}
      </TableCell>
    ),
  },
  region: {
    span: 1,
    header: <TableHeaderCell>Region</TableHeaderCell>,
    cell: ({ run, path, regionByMasterQueue }) => (
      <TableCell to={path}>
        {run.region ? (
          <RegionLabel
            region={regionByMasterQueue.get(run.region) ?? { name: run.region }}
            iconClassName="size-4"
          />
        ) : (
          "–"
        )}
      </TableCell>
    ),
  },
  test: {
    span: 1,
    header: <TableHeaderCell>Test</TableHeaderCell>,
    cell: ({ run, path }) => (
      <TableCell to={path}>
        {run.isTest ? (
          <CheckIcon className="size-4 text-text-dimmed group-hover/table-row:text-text-bright" />
        ) : (
          "–"
        )}
      </TableCell>
    ),
  },
  created: {
    span: 1,
    header: <TableHeaderCell>Created at</TableHeaderCell>,
    cell: ({ run, path }) => (
      <TableCell to={path}>{run.createdAt ? <DateTime date={run.createdAt} /> : "–"}</TableCell>
    ),
  },
  delayed: {
    span: 1,
    header: (
      <TableHeaderCell
        disableTooltipHoverableContent={false}
        tooltip={
          <div className="max-w-xs p-1">
            <Paragraph variant="small" className="text-wrap! text-text-dimmed" spacing>
              When you want to trigger a task now, but have it run at a later time, you can use the
              delay option.
            </Paragraph>
            <Paragraph variant="small" className="text-wrap! text-text-dimmed" spacing>
              Runs that are delayed and have not been enqueued yet will display in the dashboard
              with a “Delayed” status.
            </Paragraph>
            <LinkButton
              to={docsPath("v3/triggering")}
              variant="docs/small"
              LeadingIcon={BookOpenIcon}
              className="mt-3"
            >
              Read docs
            </LinkButton>
          </div>
        }
      >
        Delayed until
      </TableHeaderCell>
    ),
    cell: ({ run, path }) => (
      <TableCell to={path}>{run.delayUntil ? <DateTime date={run.delayUntil} /> : "–"}</TableCell>
    ),
  },
  ttl: {
    span: 1,
    header: (
      <TableHeaderCell
        disableTooltipHoverableContent={false}
        tooltip={
          <div className="max-w-xs p-1">
            <Paragraph variant="small" className="text-wrap! text-text-dimmed" spacing>
              You can set a TTL (time to live) when triggering a task, which will automatically
              expire the run if it hasn’t started within the specified time.
            </Paragraph>
            <Paragraph variant="small" className="text-wrap! text-text-dimmed" spacing>
              All runs in development have a default ttl of 10 minutes. You can disable this by
              setting the ttl option.
            </Paragraph>
            <LinkButton
              to={docsPath("v3/triggering")}
              variant="docs/small"
              LeadingIcon={BookOpenIcon}
              className="mt-3"
            >
              Read docs
            </LinkButton>
          </div>
        }
      >
        TTL
      </TableHeaderCell>
    ),
    cell: ({ run, path }) => <TableCell to={path}>{run.ttl ?? "–"}</TableCell>,
  },
  tags: {
    span: 1,
    header: (
      <TableHeaderCell
        disableTooltipHoverableContent={false}
        tooltip={
          <div className="max-w-xs p-1">
            <Paragraph variant="small" className="text-wrap! text-text-dimmed" spacing>
              You can add tags to a run and then filter runs using them.
            </Paragraph>
            <Paragraph variant="small" className="text-wrap! text-text-dimmed" spacing>
              You can add tags when triggering a run or inside the run function.
            </Paragraph>
            <LinkButton
              to={docsPath("v3/tags")}
              variant="docs/small"
              LeadingIcon={BookOpenIcon}
              className="mt-3"
            >
              Read docs
            </LinkButton>
          </div>
        }
      >
        Tags
      </TableHeaderCell>
    ),
    cell: ({ run, path }) => (
      <TableCell to={path} actionClassName="py-1" className="pr-16">
        <div className="flex gap-1">
          {run.tags.length > 0 ? run.tags.map((tag) => <RunTag key={tag} tag={tag} />) : "–"}
        </div>
      </TableCell>
    ),
  },
};

const SMART_SOURCE_LABELS: Record<SmartColumnSource, string> = {
  payload: "payload",
  metadata: "metadata",
  output: "output",
};

function SmartColumnHeader({ def }: { def: SmartColumnDef }) {
  return (
    <TableHeaderCell>
      <span className="flex items-center gap-1">
        <span className="truncate">{def.label}</span>
        {/* The bolt is the tooltip trigger, so the cell doesn't also get an info icon. */}
        <SimpleTooltip
          disableHoverableContent
          button={<SmartColumnIcon className="size-4 flex-none text-text-dimmed" />}
          content={
            <Paragraph
              variant="extra-small"
              className="max-w-xs text-wrap! normal-case tracking-normal text-text-dimmed"
            >
              Reads <span className="font-mono text-text-bright">{def.path}</span> from each run's{" "}
              {SMART_SOURCE_LABELS[def.source]}, shown as {def.displayAs}. Display only, so this
              column can't be sorted or filtered.
            </Paragraph>
          }
        />
      </span>
    </TableHeaderCell>
  );
}

function SmartColumnCell({
  def,
  run,
  path,
  parsed,
}: {
  def: SmartColumnDef;
  run: NextRunListItem;
  path: string;
  parsed: ParsedSource | undefined;
}) {
  const numeric = isNumericSmartDisplay(def.displayAs);
  const cell = extractSmartValue(parsed ?? { state: "empty" }, def.path);

  return (
    <TableCell to={path} className={numeric ? "text-right tabular-nums" : undefined}>
      <SmartCellContent cell={cell} def={def} provisional={!run.hasFinished} truncate />
    </TableCell>
  );
}

const EMPTY_SOURCES: Partial<Record<SmartColumnSource, ParsedSource>> = {};

function buildRowSources(
  run: NextRunListItem,
  sources: SmartColumnSource[]
): Partial<Record<SmartColumnSource, ParsedSource>> {
  const result: Partial<Record<SmartColumnSource, ParsedSource>> = {};
  for (const source of sources) {
    switch (source) {
      case "payload":
        result.payload = parseSource({ data: run.payload, dataType: run.payloadType });
        break;
      case "metadata":
        result.metadata = parseSource({ data: run.metadata, dataType: run.metadataType });
        break;
      case "output":
        result.output = parseSource({ data: run.output, dataType: run.outputType });
        break;
    }
  }
  return result;
}

function columnKey(col: ResolvedColumn): string {
  return col.kind === "standard" ? `std:${col.def.id}` : `smart:${col.index}`;
}

function ColumnHeader({ column }: { column: ResolvedColumn }) {
  if (column.kind === "smart") {
    return <SmartColumnHeader def={column.def} />;
  }
  return STANDARD_RENDERERS[column.def.id]?.header ?? null;
}

function ColumnCell({ column, ctx }: { column: ResolvedColumn; ctx: CellRenderContext }) {
  if (column.kind === "smart") {
    return (
      <SmartColumnCell
        def={column.def}
        run={ctx.run}
        path={ctx.path}
        parsed={ctx.sources[column.def.source]}
      />
    );
  }
  return STANDARD_RENDERERS[column.def.id]?.cell(ctx) ?? null;
}

export function TaskRunsTable({
  total,
  hasFilters,
  filters,
  runs,
  rootOnlyDefault,
  disableAdjacentRows = false,
  isLoading = false,
  allowSelection = false,
  variant = "dimmed",
  additionalTableState,
  showTopBorder = true,
  stickyHeader = false,
  childrenStatusesBasePath,
  enableSmartColumns = true,
  environmentColumnVerb,
  canCancelRuns = true,
  canReplayRuns = true,
  canWidenPeriod = false,
  extraColumns = [],
}: RunsTableProps) {
  const disconnected = useLoaderDisconnected();
  const showLoading = isLoading && !disconnected;
  const regions = useRegions();
  const regionByMasterQueue = new Map(regions.map((r) => [r.masterQueue, r] as const));
  const organization = useOrganization();
  const project = useProject();
  const environment = useEnvironment();
  const checkboxes = useRef<(HTMLInputElement | null)[]>([]);
  const { has, hasAll, select, deselect, toggle } = useSelectedItems(allowSelection);
  const { isManagedCloud } = useFeatures();
  const { value, values } = useSearchParams();
  const location = useOptimisticLocation();
  const params = new URLSearchParams(location.search || "");
  if (!value("rootOnly")) {
    params.set("rootOnly", String(rootOnlyDefault));
  }
  if (additionalTableState) {
    for (const [key, val] of Object.entries(additionalTableState)) {
      params.set(key, val);
    }
  }
  const search = params.toString();
  /** TableState has to be encoded as a separate URI component, so it's merged under one, 'tableState' param */
  const tableStateParam = disableAdjacentRows ? "" : encodeURIComponent(search);

  const isDevelopment = environment.type === "DEVELOPMENT";
  const colsParam = value("cols");
  const hideParam = value("hide");
  const scFromUrl = values("sc");
  const scKey = scFromUrl.join(" ");
  const layout = useMemo(() => {
    const runtime: RunColumnRuntime = { isManagedCloud, isDevelopment };
    return resolveColumnLayout(parseColumnParams(colsParam, scFromUrl, hideParam), runtime);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [colsParam, hideParam, scKey, isManagedCloud, isDevelopment]);

  const visibleColumns = useMemo(
    () => (enableSmartColumns ? layout.visible : layout.visible.filter((c) => c.kind !== "smart")),
    [layout, enableSmartColumns]
  );
  const referencedSources = useMemo(() => visibleSmartSources(visibleColumns), [visibleColumns]);

  const sourcesByRunId = useMemo(() => {
    const map = new Map<string, Partial<Record<SmartColumnSource, ParsedSource>>>();
    if (referencedSources.length === 0) return map;
    for (const run of runs) {
      map.set(run.id, buildRowSources(run, referencedSources));
    }
    return map;
  }, [runs, referencedSources]);

  const dataColSpan = visibleColumns.reduce(
    (sum, col) => sum + (col.kind === "standard" ? (STANDARD_RENDERERS[col.def.id]?.span ?? 1) : 1),
    0
  );
  const totalColSpan =
    (allowSelection ? 1 : 0) +
    dataColSpan +
    extraColumns.length +
    (environmentColumnVerb ? 1 : 0) +
    1;
  // Extra columns go right after Status, or last when Status is hidden.
  const extrasAfter = visibleColumns.some((c) => c.kind === "standard" && c.def.id === "status")
    ? "status"
    : null;
  const placeExtras = (col: ResolvedColumn | null) =>
    col === null ? extrasAfter === null : col.kind === "standard" && col.def.id === extrasAfter;

  const navigateCheckboxes = useCallback(
    (event: React.KeyboardEvent<HTMLInputElement>, index: number) => {
      //indexes are out by one because of the header row
      if (event.key === "ArrowUp" && index > 0) {
        checkboxes.current[index - 1]?.focus();

        if (event.shiftKey) {
          const oldItem = runs.at(index - 1);
          const newItem = runs.at(index - 2);
          const itemsIds = [oldItem?.friendlyId, newItem?.friendlyId].filter(Boolean);
          select(itemsIds);
        }
      } else if (event.key === "ArrowDown" && index < checkboxes.current.length - 1) {
        checkboxes.current[index + 1]?.focus();

        if (event.shiftKey) {
          const oldItem = runs.at(index - 1);
          const newItem = runs.at(index);
          const itemsIds = [oldItem?.friendlyId, newItem?.friendlyId].filter(Boolean);
          select(itemsIds);
        }
      }
    },
    [checkboxes, runs, select]
  );

  return (
    <Table
      variant={variant}
      className="max-h-full overflow-y-auto"
      showTopBorder={showTopBorder}
      stickyHeader={stickyHeader}
    >
      <TableHeader>
        <TableRow>
          {allowSelection && (
            <TableHeaderCell className="pl-3 pr-0">
              {runs.length > 0 && (
                <Checkbox
                  checked={hasAll(runs.map((r) => r.friendlyId))}
                  onChange={(element) => {
                    const ids = runs.map((r) => r.friendlyId);
                    const checked = element.currentTarget.checked;
                    if (checked) {
                      select(ids);
                    } else {
                      deselect(ids);
                    }
                  }}
                  ref={(r) => {
                    checkboxes.current[0] = r;
                  }}
                  onKeyDown={(event) => navigateCheckboxes(event, 0)}
                />
              )}
            </TableHeaderCell>
          )}
          {environmentColumnVerb ? <TableHeaderCell>Env</TableHeaderCell> : null}
          {visibleColumns.map((col) => (
            <Fragment key={columnKey(col)}>
              <ColumnHeader column={col} />
              {placeExtras(col) &&
                extraColumns.map((extra) => <Fragment key={extra.id}>{extra.header}</Fragment>)}
            </Fragment>
          ))}
          {placeExtras(null) &&
            extraColumns.map((extra) => <Fragment key={extra.id}>{extra.header}</Fragment>)}
          <TableHeaderCell>
            <span className="sr-only">Go to page</span>
          </TableHeaderCell>
        </TableRow>
      </TableHeader>
      <TableBody>
        {total === 0 && !hasFilters && !filters.period ? (
          <TableBlankRow colSpan={totalColSpan}>
            {!showLoading && <NoRuns title="No runs found" />}
          </TableBlankRow>
        ) : runs.length === 0 ? (
          <BlankState
            isLoading={showLoading}
            filters={filters}
            colSpan={totalColSpan}
            canWidenPeriod={canWidenPeriod}
          />
        ) : (
          runs.map((run, index) => {
            const searchParams = new URLSearchParams();
            if (tableStateParam) {
              searchParams.set("tableState", tableStateParam);
            }
            const path = v3RunSpanPath(
              organization,
              project,
              run.environment,
              run,
              {
                spanId: run.spanId,
              },
              searchParams
            );
            const sources = sourcesByRunId.get(run.id) ?? EMPTY_SOURCES;
            return (
              <TableRow key={run.id}>
                {allowSelection && (
                  <TableCell className="pl-3 pr-0">
                    <Checkbox
                      checked={has(run.friendlyId)}
                      onChange={() => {
                        toggle(run.friendlyId);
                      }}
                      ref={(r) => {
                        checkboxes.current[index + 1] = r;
                      }}
                      onKeyDown={(event) => navigateCheckboxes(event, index + 1)}
                    />
                  </TableCell>
                )}
                {environmentColumnVerb ? (
                  <TableCell to={path}>
                    <SimpleTooltip
                      asChild
                      button={
                        <span className="flex w-fit">
                          <EnvironmentIcon environment={run.environment} className="size-4" />
                        </span>
                      }
                      content={`${environmentColumnVerb} ${environmentFullTitle(run.environment)}`}
                      disableHoverableContent
                    />
                  </TableCell>
                ) : null}
                {visibleColumns.map((col) => (
                  <Fragment key={columnKey(col)}>
                    <ColumnCell
                      column={col}
                      ctx={{
                        run,
                        path,
                        regionByMasterQueue,
                        childrenStatusesBasePath,
                        sources,
                      }}
                    />
                    {placeExtras(col) &&
                      extraColumns.map((extra) => (
                        <Fragment key={extra.id}>{extra.cell(run, path)}</Fragment>
                      ))}
                  </Fragment>
                ))}
                {placeExtras(null) &&
                  extraColumns.map((extra) => (
                    <Fragment key={extra.id}>{extra.cell(run, path)}</Fragment>
                  ))}
                <RunActionsCell
                  run={run}
                  path={path}
                  canCancelRuns={canCancelRuns}
                  canReplayRuns={canReplayRuns}
                />
              </TableRow>
            );
          })
        )}
        {showLoading && (
          <TableBlankRow
            colSpan={totalColSpan}
            className="absolute left-0 top-0 flex h-full w-full items-center justify-center gap-2 bg-background-dimmed"
          >
            <Spinner /> <span className="text-text-dimmed">Loading…</span>
          </TableBlankRow>
        )}
      </TableBody>
    </Table>
  );
}

function RunActionsCell({
  run,
  path,
  canCancelRuns,
  canReplayRuns,
}: {
  run: NextRunListItem;
  path: string;
  canCancelRuns: boolean;
  canReplayRuns: boolean;
}) {
  const location = useLocation();

  if (!run.isCancellable && !run.isReplayable) return <TableCell to={path}>{""}</TableCell>;

  return (
    <TableCellMenu
      isSticky
      popoverContent={
        <>
          <PopoverMenuItem
            to={path}
            icon={ArrowRightIcon}
            leadingIconClassName="text-blue-500"
            title="View run"
          />
          {run.isCancellable &&
            (canCancelRuns ? (
              <Dialog>
                <DialogTrigger
                  asChild
                  className="size-6 rounded-sm p-1 text-text-dimmed transition hover:bg-background-raised hover:text-text-bright"
                >
                  <Button
                    variant="small-menu-item"
                    LeadingIcon={NoSymbolIcon}
                    leadingIconClassName="text-error"
                    fullWidth
                    textAlignLeft
                    className="w-full px-1.5 py-[0.9rem]"
                  >
                    Cancel run
                  </Button>
                </DialogTrigger>
                <CancelRunDialog
                  runFriendlyId={run.friendlyId}
                  redirectPath={`${location.pathname}${location.search}`}
                />
              </Dialog>
            ) : (
              <Button
                variant="small-menu-item"
                LeadingIcon={NoSymbolIcon}
                leadingIconClassName="text-error"
                fullWidth
                textAlignLeft
                className="w-full px-1.5 py-[0.9rem]"
                disabled
                tooltip="You don't have permission to cancel runs"
              >
                Cancel run
              </Button>
            ))}
          {run.isReplayable &&
            (canReplayRuns ? (
              <Dialog>
                <DialogTrigger
                  asChild
                  className="h-6 w-6 rounded-sm p-1 text-text-dimmed transition hover:bg-background-raised hover:text-text-bright"
                >
                  <Button
                    variant="small-menu-item"
                    LeadingIcon={ArrowPathIcon}
                    leadingIconClassName="text-success"
                    fullWidth
                    textAlignLeft
                    className="w-full px-1.5 py-[0.9rem]"
                  >
                    Replay run…
                  </Button>
                </DialogTrigger>
                <ReplayRunDialog
                  runFriendlyId={run.friendlyId}
                  failedRedirect={`${location.pathname}${location.search}`}
                />
              </Dialog>
            ) : (
              <Button
                variant="small-menu-item"
                LeadingIcon={ArrowPathIcon}
                leadingIconClassName="text-success"
                fullWidth
                textAlignLeft
                className="w-full px-1.5 py-[0.9rem]"
                disabled
                tooltip="You don't have permission to replay runs"
              >
                Replay run…
              </Button>
            ))}
        </>
      }
      hiddenButtons={
        <>
          {run.isCancellable && canCancelRuns && (
            <SimpleTooltip
              button={
                <Dialog>
                  <DialogTrigger
                    asChild
                    className="size-6 rounded-sm p-1 text-text-bright transition hover:bg-background-raised"
                  >
                    <NoSymbolIcon className="size-3" />
                  </DialogTrigger>
                  <CancelRunDialog
                    runFriendlyId={run.friendlyId}
                    redirectPath={`${location.pathname}${location.search}`}
                  />
                </Dialog>
              }
              content="Cancel run"
              side="left"
              disableHoverableContent
            />
          )}
          {run.isCancellable && canCancelRuns && run.isReplayable && canReplayRuns && (
            <div className="mx-0.5 h-6 w-px bg-grid-dimmed" />
          )}
          {run.isReplayable && canReplayRuns && (
            <SimpleTooltip
              button={
                <Dialog>
                  <DialogTrigger
                    asChild
                    className="h-6 w-6 rounded-sm p-1 text-text-bright transition hover:bg-background-raised"
                  >
                    <ArrowPathIcon className="size-3" />
                  </DialogTrigger>
                  <ReplayRunDialog
                    runFriendlyId={run.friendlyId}
                    failedRedirect={`${location.pathname}${location.search}`}
                  />
                </Dialog>
              }
              content="Replay run…"
              side="left"
              disableHoverableContent
            />
          )}
        </>
      }
    />
  );
}
