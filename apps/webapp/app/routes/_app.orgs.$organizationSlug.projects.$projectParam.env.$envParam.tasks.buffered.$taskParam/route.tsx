import * as Ariakit from "@ariakit/react";
import { KeyIcon } from "@heroicons/react/20/solid";
import { type ShouldRevalidateFunction, useLocation } from "@remix-run/react";
import { type LoaderFunctionArgs } from "@remix-run/server-runtime";
import { BufferConfig, formatDurationMilliseconds } from "@trigger.dev/core/v3";
import { parseNaturalLanguageDurationInMs } from "@trigger.dev/core/v3/isomorphic";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { typeddefer, useTypedLoaderData } from "remix-typedjson";
import { BufferedTaskIcon } from "~/assets/icons/BufferedTaskIcon";
import { taskAgentPageContext } from "~/components/dashboard-agent/suggested-prompts";
import { PageBody, PageContainer } from "~/components/layout/AppLayout";
import { getChartColorByName } from "~/components/code/chartColors";
import { AppliedFilter } from "~/components/primitives/AppliedFilter";
import { buildActivityTimeAxis } from "~/components/primitives/charts/activityTimeAxis";
import { Bar } from "~/components/primitives/Bar";
import { ChartBlankState } from "~/components/primitives/charts/ChartBlankState";
import { Chart, type ChartConfig } from "~/components/primitives/charts/ChartCompound";
import { ChartSyncProvider } from "~/components/primitives/charts/ChartSyncContext";
import { CopyableText } from "~/components/primitives/CopyableText";
import { DeferredContent } from "~/components/primitives/detail/DeferredContent";
import {
  DetailPageTitle,
  DetailProperty,
  PropertyGroup,
  PropertyPair,
} from "~/components/primitives/detail/DetailPage";
import { ChartSkeleton, SkeletonBone } from "~/components/primitives/detail/DetailSections";
import { NavBar } from "~/components/primitives/PageHeader";
import { Paragraph } from "~/components/primitives/Paragraph";
import {
  Popover,
  PopoverContent,
  PopoverMenuItem,
  PopoverTrigger,
} from "~/components/primitives/Popover";
import { TableCell, TableHeaderCell } from "~/components/primitives/Table";
import { InfoIconTooltip, SimpleTooltip } from "~/components/primitives/Tooltip";
import { FilterMenuProvider, IdFilterDropdown } from "~/components/runs/v3/SharedFilters";
import type { RunsTableExtraColumn } from "~/components/runs/v3/TaskRunsTable";
import { TaskDetailView } from "~/components/tasks/TaskDetailView";
import { useEnvironment } from "~/hooks/useEnvironment";
import { useOrganization } from "~/hooks/useOrganizations";
import { useProject } from "~/hooks/useProject";
import { useSearchParams } from "~/hooks/useSearchParam";
import { useZoomToTimeFilter } from "~/hooks/useZoomToTimeFilter";
import {
  type BufferedRunsActivity,
  type BufferedRunsSeries,
  type BufferedRunSizes,
  type BufferedRunStats,
  BufferedTaskPresenter,
} from "~/presenters/v3/BufferedTaskPresenter.server";
import { loadTaskDetailPage, taskQueueAction } from "~/presenters/v3/TaskDetailPage.server";
import { clickhouseFactory } from "~/services/clickhouse/clickhouseFactoryInstance.server";
import { onlyDetailTabChanged } from "~/utils/detailTabRevalidation";
import type { Handle } from "~/utils/handle";
import { formatNumber, formatNumberCompact } from "~/utils/numberFormatter";
import { pageMeta } from "~/utils/pageTitle";
import { v3EnvironmentPath } from "~/utils/pathBuilder";

export const handle: Handle = {
  agentPageContext: (data) => taskAgentPageContext(data),
};

export const meta = pageMeta<typeof loader>(({ data, params }) => [
  data?.task?.slug ?? params.taskParam ?? "Task",
  "Buffered tasks",
]);

/**
 * A buffer.task(): the task page (Runs, Queue, the rail). The Runs tab charts runs over time by buffer key
 * beside the period's run stats, and its runs list adds each run's items, how long its window was
 * open and its buffer key. A buffer key filter narrows the chart, the stats and the list. The
 * rail shows the window limits.
 */
export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { project, environment, time, bufferKey, page } = await loadTaskDetailPage({
    request,
    params,
    triggerSource: "BUFFERED",
  });

  const clickhouse = await clickhouseFactory.getClickhouseForOrganization(
    project.organizationId,
    "standard"
  );
  const presenter = new BufferedTaskPresenter(clickhouse);
  const scope = {
    organizationId: project.organizationId,
    projectId: project.id,
    environmentId: environment.id,
    taskSlug: page.task.slug,
    from: time.from,
    to: time.to,
    bufferKey,
  };
  const bufferConfig = BufferConfig.safeParse(page.task.config).data ?? null;
  const maxItems = bufferConfig && bufferConfig.maxItems > 0 ? bufferConfig.maxItems : undefined;

  return typeddefer({
    ...page,
    bufferConfig,
    runsActivity: presenter
      .getRunsActivity(scope)
      .catch((): BufferedRunsActivity => ({ data: [], series: [] })),
    windowStats: presenter.getStats(scope).catch(() => null),
    runSizes: maxItems
      ? presenter.getRunSizes(scope, maxItems).catch(() => null)
      : Promise.resolve(null),
  });
};

/** The Queue tab's pause, resume and override buttons post here. */
export const action = taskQueueAction;

/** Every tab's data is already loaded: switching tabs doesn't run the loader again. */
export const shouldRevalidate: ShouldRevalidateFunction = (args) =>
  onlyDetailTabChanged(args) ? false : args.defaultShouldRevalidate;

type LoaderData = ReturnType<typeof useTypedLoaderData<typeof loader>>;
type Limits = NonNullable<LoaderData["bufferConfig"]>;

export default function Page() {
  const data = useTypedLoaderData<typeof loader>();
  const organization = useOrganization();
  const project = useProject();
  const environment = useEnvironment();
  const location = useLocation();
  const params = new URLSearchParams(location.search);
  const bufferKeyApplied = !!params.get(BUFFER_KEY_PARAM);
  params.delete("tab");
  const retainKey = params.toString();
  const maxDelayMs = data.bufferConfig
    ? (parseNaturalLanguageDurationInMs(data.bufferConfig.maxDelay) ?? undefined)
    : undefined;

  return (
    <PageContainer>
      <NavBar>
        <DetailPageTitle
          title={data.task.slug}
          backButton={{ to: v3EnvironmentPath(organization, project, environment), text: "Tasks" }}
        />
      </NavBar>
      <PageBody scrollable={false}>
        <TaskDetailView
          data={data}
          runsChart={
            <WindowsBand
              activity={data.runsActivity}
              stats={data.windowStats}
              runSizes={data.runSizes}
              retainKey={retainKey}
            />
          }
          runColumns={bufferRunColumns(data.bufferConfig, maxDelayMs)}
          runFilter={{ control: <BufferKeyFilter />, applied: bufferKeyApplied }}
          railAfterDetails={<BufferRail limits={data.bufferConfig} maxDelayMs={maxDelayMs} />}
        />
      </PageBody>
    </PageContainer>
  );
}

// ---------- Runs over time ----------

const ITEMS_COLOR = "#A78BFA";

function WindowsBand({
  activity,
  stats,
  runSizes,
  retainKey,
}: {
  activity: Promise<BufferedRunsActivity>;
  stats: Promise<BufferedRunStats | null>;
  runSizes: Promise<BufferedRunSizes | null>;
  retainKey: string;
}) {
  const zoomToTimeFilter = useZoomToTimeFilter();
  const statsAndActivity = useMemo(() => Promise.all([stats, activity]), [stats, activity]);
  const statsAndSizes = useMemo(() => Promise.all([stats, runSizes]), [stats, runSizes]);
  const panelSkeleton = (
    <div className="hidden min-w-0 flex-col justify-between border-l border-grid-bright px-4 pb-3 pt-3 @2xl:flex">
      <SkeletonBone className="h-10 w-24" />
      <SkeletonBone className="h-3 w-40" />
    </div>
  );

  return (
    // The panel only shows when the main column has room for it beside the chart; below that,
    // the chart's heading carries the runs and the savings.
    <div className="@container flex-none border-b border-grid-bright">
      <div className="grid h-44 grid-cols-1 @2xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <div className="flex min-w-0 flex-col gap-1.5 px-3 pb-2 pt-2.5">
          <DeferredContent
            resolve={statsAndActivity}
            retainKey={retainKey}
            fallback={<SkeletonBone className="h-5 w-48" />}
            errorElement={<span className="h-5" />}
          >
            {([statsResult, activityResult]) => (
              <RunsHeading stats={statsResult} series={activityResult.series} />
            )}
          </DeferredContent>
          <div className="min-h-0 flex-1">
            <DeferredContent
              resolve={activity}
              retainKey={retainKey}
              fallback={<ChartSkeleton bars={42} />}
              errorElement={<ChartSkeleton bars={42} />}
            >
              {(result) =>
                result.series.length > 0 ? (
                  <ChartSyncProvider onZoom={zoomToTimeFilter}>
                    <RunsChart activity={result} />
                  </ChartSyncProvider>
                ) : (
                  <ChartBlankState icon={BufferedTaskIcon} message="No runs in this period" />
                )
              }
            </DeferredContent>
          </div>
        </div>
        <DeferredContent
          resolve={statsAndSizes}
          retainKey={retainKey}
          fallback={panelSkeleton}
          errorElement={panelSkeleton}
        >
          {([statsResult, sizes]) => <RunSizesPanel stats={statsResult} sizes={sizes} />}
        </DeferredContent>
      </div>
    </div>
  );
}

/** Bright numbers inside a dimmed sentence, like the queue summary. */
function Num({ value, compact = false }: { value: number; compact?: boolean }) {
  const full = formatNumber(value);
  if (!compact || value < 100_000) {
    return <span className="tabular-nums text-text-bright">{full}</span>;
  }
  return (
    <SimpleTooltip
      asChild
      disableHoverableContent
      content={full}
      button={<span className="tabular-nums text-text-bright">{formatNumberCompact(value)}</span>}
    />
  );
}

/** Runs in the period and the chart's legend; below the panel's width also the items and savings. */
function RunsHeading({
  stats,
  series,
}: {
  stats: BufferedRunStats | null;
  series: BufferedRunsSeries[];
}) {
  const { replace } = useSearchParams();
  const ratio = stats ? runsRatio(stats) : null;
  const stacked = series.length > 1;
  const colorOf = (entry: BufferedRunsSeries) =>
    seriesColor(entry, series.indexOf(entry), series.length);
  const select = (bufferKey: string) =>
    replace({ [BUFFER_KEY_PARAM]: bufferKey, cursor: undefined, direction: undefined });

  return (
    <div className="flex h-5 items-center gap-4 whitespace-nowrap text-xs text-text-dimmed">
      <span className="flex flex-none items-center gap-2">
        {stacked ? null : <Swatch color={ITEMS_COLOR} />}
        <span>
          <Num value={stats?.runs ?? 0} /> runs
          {stats ? (
            <span className="@2xl:hidden">
              {" "}
              for <Num value={stats.items} /> items
              {ratio ? (
                <>
                  , <span className="text-text-bright">{ratio}×</span> fewer runs
                </>
              ) : null}
            </span>
          ) : null}
        </span>
      </span>
      {stacked ? (
        <>
          <KeysLegend
            keys={series.filter((entry) => entry.bufferKey !== undefined)}
            colorOf={colorOf}
            onSelect={select}
          />
          {series
            .filter((entry) => entry.bufferKey === undefined)
            .map((entry) => (
              <LegendItem key={entry.key} entry={entry} color={colorOf(entry)} />
            ))}
        </>
      ) : null}
    </div>
  );
}

const LEGEND_GAP_PX = 12; // gap-3

/**
 * The buffer keys on one line: as many as fit, then "+N more" with the rest in a popover. A hidden
 * copy of every key (and of the "+N more" button) gives the widths; the row recounts on resize.
 */
function KeysLegend({
  keys,
  colorOf,
  onSelect,
}: {
  keys: BufferedRunsSeries[];
  colorOf: (entry: BufferedRunsSeries) => string;
  onSelect: (bufferKey: string) => void;
}) {
  const rowRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState(keys.length);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const row = rowRef.current;
    const measure = measureRef.current;
    if (!row || !measure) return;
    const count = () => {
      const widths = Array.from(measure.children, (child) => (child as HTMLElement).offsetWidth);
      const more = widths.pop() ?? 0;
      const width = (n: number) =>
        widths.slice(0, n).reduce((sum, w) => sum + w, 0) + LEGEND_GAP_PX * Math.max(0, n - 1);
      const available = row.clientWidth;
      if (width(widths.length) <= available) return setFit(widths.length);
      let n = widths.length - 1;
      while (n > 0 && width(n) + LEGEND_GAP_PX + more > available) n--;
      setFit(n);
    };
    count();
    const observer = new ResizeObserver(count);
    observer.observe(row);
    return () => observer.disconnect();
  }, [keys]);

  const shown = keys.slice(0, fit);
  const rest = keys.slice(fit);
  const item = (entry: BufferedRunsSeries) => (
    <LegendItem
      key={entry.key}
      entry={entry}
      color={colorOf(entry)}
      onSelect={() => onSelect(entry.bufferKey ?? "")}
    />
  );

  return (
    <div ref={rowRef} className="relative flex min-w-0 flex-1 items-center gap-3 overflow-hidden">
      <div
        ref={measureRef}
        aria-hidden
        className="invisible absolute left-0 top-0 flex w-max items-center gap-3"
      >
        {keys.map((entry) => (
          // The visible keys pad by px-1 inside -mx-1, so their footprint is the content alone.
          <span key={entry.key} className="flex max-w-[24ch] items-center gap-1.5">
            <Swatch color={colorOf(entry)} />
            <span className="min-w-0 truncate">{seriesLabel(entry)}</span>
          </span>
        ))}
        <span className="px-1">+{keys.length} more</span>
      </div>
      {shown.map(item)}
      {rest.length > 0 ? (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <button
              type="button"
              className="flex-none cursor-pointer rounded px-1 text-text-dimmed transition hover:bg-surface-hover-subtle hover:text-text-bright focus-custom"
            >
              +{rest.length} more
            </button>
          </PopoverTrigger>
          <PopoverContent align="start" className="flex flex-col p-1">
            {rest.map((entry) => (
              <PopoverMenuItem
                key={entry.key}
                title={
                  <span className="flex min-w-0 items-center gap-1.5">
                    <Swatch color={colorOf(entry)} />
                    <span className="max-w-[40ch] truncate">{seriesLabel(entry)}</span>
                    <span className="ml-2 tabular-nums text-text-dimmed">
                      {formatNumber(entry.runs)}
                    </span>
                  </span>
                }
                onClick={() => {
                  setOpen(false);
                  onSelect(entry.bufferKey ?? "");
                }}
              />
            ))}
          </PopoverContent>
        </Popover>
      ) : null}
    </div>
  );
}

/** A buffer key applies the buffer key filter when clicked; Other keys and No key only describe. */
function LegendItem({
  entry,
  color,
  onSelect,
}: {
  entry: BufferedRunsSeries;
  color: string;
  onSelect?: () => void;
}) {
  const label = seriesLabel(entry);
  const content = (
    <>
      <Swatch color={color} />
      <span className="min-w-0 truncate">{label}</span>
    </>
  );
  return (
    <SimpleTooltip
      asChild
      disableHoverableContent
      content={
        onSelect
          ? `${label}: ${formatNumber(entry.runs)} runs. Click to show only this key's runs.`
          : `${label}: ${formatNumber(entry.runs)} runs`
      }
      button={
        onSelect ? (
          <button
            type="button"
            onClick={onSelect}
            className="-mx-1 flex max-w-[24ch] flex-none cursor-pointer items-center gap-1.5 rounded px-1 transition hover:bg-surface-hover-subtle hover:text-text-bright focus-custom"
          >
            {content}
          </button>
        ) : (
          <span className="flex max-w-[24ch] flex-none items-center gap-1.5">{content}</span>
        )
      }
    />
  );
}

function Swatch({ color }: { color: string }) {
  return <span className="size-2 flex-none rounded-[2px]" style={{ backgroundColor: color }} />;
}

// Eight hues far enough apart to tell neighbors in a stack apart, from the query charts' palette.
const KEY_COLORS = ["Purple", "Green", "Amber", "Red", "Cyan", "Pink", "Lime", "Orange"].map(
  getChartColorByName
);

function seriesLabel(entry: BufferedRunsSeries) {
  if (entry.bufferKey !== undefined) return entry.bufferKey;
  return entry.key === "other" ? "Other keys" : entry.key === "none" ? "No key" : "Runs";
}

/** One series (a single key, or filtered to one) keeps the items color, like an unstacked chart. */
function seriesColor(entry: BufferedRunsSeries, index: number, count: number) {
  if (count === 1) return ITEMS_COLOR;
  // Two grays that read apart in both themes (the chart only takes hex or a few theme tokens).
  if (entry.key === "other") return "#878C99";
  if (entry.key === "none") return "#4D525B";
  return KEY_COLORS[index % KEY_COLORS.length];
}

function RunsChart({ activity }: { activity: BufferedRunsActivity }) {
  const { tickFormatter, tooltipLabelFormatter } = useMemo(
    () => buildActivityTimeAxis(activity.data),
    [activity.data]
  );
  const config = useMemo(
    (): ChartConfig =>
      Object.fromEntries(
        activity.series.map((entry, index) => [
          entry.key,
          {
            label: seriesLabel(entry),
            color: seriesColor(entry, index, activity.series.length),
          },
        ])
      ),
    [activity.series]
  );

  return (
    <Chart.Root
      config={config}
      data={activity.data}
      dataKey="bucket"
      series={activity.series.map((entry) => entry.key)}
      fillContainer
    >
      <Chart.Bar
        stackId="keys"
        barRadius={0}
        xAxisProps={{ tickFormatter }}
        tooltipLabelFormatter={tooltipLabelFormatter}
      />
    </Chart.Root>
  );
}

// ---------- How full the runs are ----------

function PanelMessage({ children }: { children: ReactNode }) {
  return (
    <div className="hidden min-w-0 items-center border-l border-grid-bright px-4 text-xs text-text-dimmed @2xl:flex">
      {children}
    </div>
  );
}

/** Runs by size from 1 item to maxItems, titled with the savings. Full runs are in color. */
function RunSizesPanel({
  stats,
  sizes,
}: {
  stats: BufferedRunStats | null;
  sizes: BufferedRunSizes | null;
}) {
  if (!stats) return <PanelMessage>The stats didn't load.</PanelMessage>;
  if (stats.runs === 0) return <PanelMessage>No runs in this period.</PanelMessage>;
  if (!sizes) return <PanelMessage>This version has no window limits indexed.</PanelMessage>;
  const ratio = runsRatio(stats);
  const peak = Math.max(1, ...sizes.buckets.map((bucket) => bucket.runs));
  const counted = sizes.buckets.reduce((sum, bucket) => sum + bucket.runs, 0);
  const full = sizes.buckets[sizes.buckets.length - 1];

  return (
    <div className="hidden min-w-0 flex-col gap-2 border-l border-grid-bright px-4 pb-2.5 pt-2.5 @2xl:flex">
      <div className="h-5 truncate text-xs leading-5 text-text-dimmed">
        <span className="text-text-bright">{ratio ? `${ratio}×` : "1×"}</span>{" "}
        {ratio ? "fewer runs than items" : "one run per item"}
      </div>
      <div className="flex min-h-0 flex-1 items-end gap-px border-b border-grid-bright">
        {sizes.buckets.map((bucket) => {
          const isFull = bucket === full;
          const range =
            bucket.from === bucket.to
              ? `${formatNumber(bucket.from)} item${bucket.from === 1 ? "" : "s"}`
              : `${formatNumber(bucket.from)} to ${formatNumber(bucket.to)} items`;
          return (
            <SimpleTooltip
              key={bucket.from}
              asChild
              disableHoverableContent
              content={`${range}${isFull ? " (full)" : ""}: ${formatNumber(bucket.runs)} runs, ${formatPercent(counted > 0 ? bucket.runs / counted : 0)}`}
              button={
                <div className="group flex h-full flex-1 items-end">
                  <div
                    className={
                      isFull
                        ? "w-full"
                        : "w-full bg-surface-control-active transition group-hover:bg-border-brightest"
                    }
                    style={{
                      height: bucket.runs > 0 ? `max(2px, ${(bucket.runs / peak) * 100}%)` : 0,
                      ...(isFull ? { backgroundColor: ITEMS_COLOR } : {}),
                    }}
                  />
                </div>
              }
            />
          );
        })}
      </div>
      <div className="flex items-center justify-between text-xxs tabular-nums text-text-faint">
        <span>1 item</span>
        <span>
          median <span className="text-text-dimmed">{formatNumber(stats.median)}</span>
        </span>
        <span style={{ color: ITEMS_COLOR }}>{formatNumber(sizes.maxItems)} (full)</span>
      </div>
    </div>
  );
}

/** Items per run, said as how many times fewer runs; null when there's nothing saved. */
function runsRatio({ items, runs }: BufferedRunStats) {
  if (runs === 0) return null;
  const ratio = items / runs;
  if (ratio < 1.05) return null;
  if (ratio >= 1000) return formatNumberCompact(Math.round(ratio));
  return ratio >= 10 ? formatNumber(Math.round(ratio)) : ratio.toFixed(1);
}

function formatPercent(fraction: number) {
  const percent = fraction * 100;
  return percent > 0 && percent < 1 ? "<1%" : `${Math.round(percent)}%`;
}

// ---------- Buffer key filter ----------

const BUFFER_KEY_PARAM = "bufferKey";

/** Narrows the chart, the stats and the runs list to one buffer key (exact match). */
function BufferKeyFilter() {
  const { value, del } = useSearchParams();
  const bufferKey = value(BUFFER_KEY_PARAM);

  return (
    <FilterMenuProvider>
      {(search, setSearch) => (
        <IdFilterDropdown
          trigger={
            <Ariakit.TooltipProvider timeout={200}>
              <Ariakit.TooltipAnchor
                render={
                  <Ariakit.Select render={<div className="group cursor-pointer focus-custom" />} />
                }
              >
                {bufferKey ? (
                  <AppliedFilter
                    label="Buffer key"
                    icon={<KeyIcon className="size-4" />}
                    value={<span className="block max-w-[24ch] truncate">{bufferKey}</span>}
                    onRemove={() => del([BUFFER_KEY_PARAM, "cursor", "direction"])}
                    removeLabel="Remove the buffer key filter"
                    variant="secondary/small"
                    className="pl-1"
                  />
                ) : (
                  <div className="flex h-6 items-center gap-1.5 rounded border border-charcoal-600 bg-secondary pl-1 pr-2 text-xs text-text-bright transition group-hover:border-charcoal-550 group-hover:bg-charcoal-600">
                    <KeyIcon className="size-4" />
                    <span>Buffer key</span>
                  </div>
                )}
              </Ariakit.TooltipAnchor>
              <Ariakit.Tooltip className="z-40 cursor-default rounded border border-charcoal-700 bg-background-bright px-2 py-1.5 text-xs">
                Show one buffer key's runs
              </Ariakit.Tooltip>
            </Ariakit.TooltipProvider>
          }
          searchValue={search}
          clearSearchValue={() => setSearch("")}
          label="Buffer key (exact match)"
          placeholder="customer_123"
          paramKey={BUFFER_KEY_PARAM}
        />
      )}
    </FilterMenuProvider>
  );
}

// ---------- Runs list columns ----------

const NO_VALUE = <span className="text-text-dimmed">–</span>;

/** Items, Open for and Buffer key, read from the buffer details on each run. */
function bufferRunColumns(
  limits: Limits | null,
  maxDelayMs: number | undefined
): RunsTableExtraColumn[] {
  return [
    {
      id: "items",
      header: <TableHeaderCell key="items">Items</TableHeaderCell>,
      cell: (run, path) => {
        const buffer = run.buffer;
        return (
          <TableCell key="items" to={path}>
            {buffer ? (
              <Meter
                value={buffer.itemCount}
                limit={
                  buffer.closeReason === "direct"
                    ? undefined
                    : (buffer.maxItems ?? limits?.maxItems)
                }
                reached={buffer.closeReason === "count"}
                format={formatNumber}
              />
            ) : (
              NO_VALUE
            )}
          </TableCell>
        );
      },
    },
    {
      id: "open-for",
      header: (
        <TableHeaderCell
          key="open-for"
          tooltip={<span>From the window's first item to its close, against maxDelay.</span>}
        >
          Open for
        </TableHeaderCell>
      ),
      cell: (run, path) => {
        const buffer = run.buffer;
        return (
          <TableCell key="open-for" to={path}>
            {buffer && buffer.closeReason !== "direct" ? (
              <Meter
                value={Math.max(0, buffer.closedAt - buffer.firstItemAt)}
                limit={buffer.maxDelayMs || maxDelayMs}
                reached={buffer.closeReason === "time"}
                format={formatMs}
              />
            ) : (
              NO_VALUE
            )}
          </TableCell>
        );
      },
    },
    {
      id: "buffer-key",
      header: <TableHeaderCell key="buffer-key">Buffer key</TableHeaderCell>,
      cell: (run) => {
        const key = run.buffer?.bufferKey;
        return (
          <TableCell key="buffer-key">
            {key ? (
              <SimpleTooltip
                content={key}
                asChild
                disableHoverableContent
                button={
                  <span className="flex h-6 max-w-80 items-center">
                    <CopyableText value={key} className="font-mono text-xs" truncate />
                  </span>
                }
              />
            ) : (
              NO_VALUE
            )}
          </TableCell>
        );
      },
    },
  ];
}

/** A value against its limit, as a small bar; the bar fills in color when the limit closed it. */
function Meter({
  value,
  limit,
  reached,
  format,
}: {
  value: number;
  limit: number | undefined;
  reached: boolean;
  format: (n: number) => string;
}) {
  if (!limit) return <span className="tabular-nums">{format(value)}</span>;
  const fraction = Math.min(1, value / limit);
  return (
    <span className="flex items-center gap-2">
      <Bar
        percent={Math.max(fraction * 100, 3)}
        fillClassName={reached ? "bg-tasks" : "bg-charcoal-500"}
        className="h-1 w-14 flex-none"
      />
      <span className="tabular-nums">
        <span className={reached ? "text-text-bright" : undefined}>{format(value)}</span>
        <span className="text-text-faint"> / {format(limit)}</span>
      </span>
    </span>
  );
}

// ---------- Rail ----------

function BufferRail({
  limits,
  maxDelayMs,
}: {
  limits: Limits | null;
  maxDelayMs: number | undefined;
}) {
  return (
    <PropertyGroup title="Buffer">
      {limits ? (
        <PropertyPair>
          <DetailProperty label="Max items">{formatNumber(limits.maxItems)}</DetailProperty>
          <DetailProperty
            label={
              <span className="flex items-center gap-1">
                Max delay
                <InfoIconTooltip
                  content={
                    <Paragraph variant="small" className="max-w-xs text-wrap! text-text-dimmed">
                      Items collect into one window per buffer key. The window runs once with all of
                      them, at {formatNumber(limits.maxItems)} items or{" "}
                      {maxDelayMs ? formatMs(maxDelayMs) : limits.maxDelay} after its first item,
                      whichever comes first.
                    </Paragraph>
                  }
                />
              </span>
            }
          >
            {maxDelayMs ? formatMs(maxDelayMs) : limits.maxDelay}
          </DetailProperty>
        </PropertyPair>
      ) : (
        <Paragraph variant="extra-small" className="text-text-dimmed">
          This version has no window limits indexed.
        </Paragraph>
      )}
    </PropertyGroup>
  );
}

function formatMs(ms: number) {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return formatDurationMilliseconds(ms, { style: "short" });
}
