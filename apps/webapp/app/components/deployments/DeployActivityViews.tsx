import { Link } from "@remix-run/react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocales } from "~/components/primitives/LocaleProvider";
import { useDimensions } from "~/hooks/useDimensions";
import { useEnvironment } from "~/hooks/useEnvironment";
import { useOptimisticLocation } from "~/hooks/useOptimisticLocation";
import { useOrganization } from "~/hooks/useOrganizations";
import { usePrefersReducedMotion } from "~/hooks/usePrefersReducedMotion";
import { useProject } from "~/hooks/useProject";
import { cn } from "~/utils/cn";
import { formatNumber } from "~/utils/numberFormatter";
import { v3EnvironmentPath } from "~/utils/pathBuilder";
import {
  type DayDeployment,
  type LoadDay,
  DeployGrid,
  DeployGridLegend,
  FADE_IN,
} from "./DeployActivityGrid";
import {
  type ActivityDay,
  GRID_WEEKS,
  calendarDayIn,
  formatDayRange,
  summarizeActivity,
} from "./deployActivityDays";

/* The deployment activity grid above the deployments list, shown with the toolbar's Activity
 * switch. `DeployActivityBand` takes its data as props (the storybook passes made-up data);
 * `DeploymentsActivityBand` at the end opens and closes it on the real data and the URL. */

/** What the activity resource route returns for the grid. */
type ActivityData = { timeZone: string; today: string; days: ActivityDay[] };

/**
 * A figure beside the grid: a quiet label over the number, which is what gets read. The label is
 * always there; the number fades in as the data arrives, into a line already its height.
 */
function Stat({
  label,
  children,
  detail,
  onHover,
}: {
  label: string;
  /** Undefined while the data loads. */
  children?: ReactNode;
  detail?: ReactNode;
  /** Called with true while the pointer is over the figure. */
  onHover?: (hovering: boolean) => void;
}) {
  return (
    <div
      className="flex min-w-0 flex-col gap-0.5"
      onMouseEnter={() => onHover?.(true)}
      onMouseLeave={() => onHover?.(false)}
    >
      <span className="text-xs text-text-dimmed">{label}</span>
      {children === undefined ? (
        <span className="h-5" />
      ) : (
        <span
          className={cn(
            "flex flex-wrap items-baseline gap-x-1.5 text-sm tabular-nums text-text-bright",
            FADE_IN
          )}
        >
          {children}
          {detail ? <span className="text-xs text-text-dimmed">{detail}</span> : null}
        </span>
      )}
    </div>
  );
}

/** Weekday names beside a grid whose weeks are columns, with the gap after them. */
const WEEKDAY_LABELS_WIDTH = 30;

/**
 * As many week columns as the element has room for, newest kept, up to a year. Undefined until
 * the element has been measured.
 */
function useFittedWeeks(cell: number, gap: number, reserved = 0) {
  const ref = useRef<HTMLDivElement>(null);
  const width = useDimensions(ref)?.width;
  const weeks =
    width === undefined
      ? undefined
      : Math.max(
          8,
          Math.min(
            GRID_WEEKS,
            Math.floor((width - reserved - WEEKDAY_LABELS_WIDTH + gap) / (cell + gap))
          )
        );
  return [ref, weeks] as const;
}

/** "Last 12 months" when the whole year fits, otherwise the weeks that do. */
function rangeLabel(weeks: number) {
  return weeks >= GRID_WEEKS ? "Last 12 months" : `Last ${weeks} weeks`;
}

/** The figures' column beside the grid, divider and gap included. Fixed, so the grid can work
 * out how many weeks it has room for before anything is drawn. */
const STATS_WIDTH = 352;
const STATS_GAP = 24;
const BAND_PADDING_X = 24;

/**
 * A year of this environment's deploys above the list. The grid sets the band's height; beside it,
 * the figures say how much and how regularly it ships, with the key under them. A click on a day
 * filters the list under it to that day.
 *
 * Without `days` it's the skeleton: the same grid, labels and key, with the squares empty and room
 * under each figure's label. The band is its full height from the start, so when the data arrives
 * the squares fill in and the numbers fade into their space, and nothing moves.
 */
export function DeployActivityBand({
  today,
  days,
  loadDay,
  selectedDay,
  dayHref,
  failedHref,
}: {
  today: string;
  /** Undefined while they load. */
  days?: ActivityDay[];
  loadDay?: LoadDay;
  selectedDay?: string;
  dayHref?: (day: string) => string;
  /** The list filtered to failed deploys. */
  failedHref?: string;
}) {
  const locales = useLocales();
  const cell = 11;
  const gap = 3;
  // The figures keep their place beside the grid; the grid gives up its oldest weeks first.
  const [ref, weeks] = useFittedWeeks(cell, gap, BAND_PADDING_X + STATS_GAP + STATS_WIDTH);
  const summary = useMemo(
    () => (days ? summarizeActivity(today, days, weeks ?? GRID_WEEKS) : undefined),
    [today, days, weeks]
  );
  const [showGap, setShowGap] = useState(false);

  return (
    <section
      ref={ref}
      aria-busy={!days || undefined}
      // The grid's height, padding and the top border: the band is this tall from its first frame.
      className="flex min-h-[calc(8.5rem+1px)] flex-none items-stretch border-t border-grid-bright px-3 py-3"
      style={{ gap: STATS_GAP }}
    >
      {/* Nothing until the band has been measured, which is before it has opened far enough to see. */}
      {weeks ? (
        <>
          <div className="flex-none">
            <DeployGrid
              label={`Deploys per day, ${rangeLabel(weeks).toLowerCase()}`}
              loading={!days}
              today={today}
              days={days ?? []}
              cell={cell}
              gap={gap}
              weeks={weeks}
              loadDay={loadDay}
              selectedDay={selectedDay}
              highlighted={showGap ? summary?.longestGap : undefined}
              dayHref={
                dayHref
                  ? (entry) =>
                      entry.total > 0 || entry.day === selectedDay ? dayHref(entry.day) : undefined
                  : undefined
              }
            />
          </div>
          <div
            className="flex flex-none flex-col justify-between gap-3 border-l border-grid-dimmed pl-6"
            style={{ width: STATS_WIDTH }}
          >
            {/* The labels are always there, so loading changes nothing but the numbers. */}
            <div className="grid grid-cols-2 gap-x-6 gap-y-3">
              <Stat label={rangeLabel(weeks)} detail={summary?.total ? "deploys" : undefined}>
                {summary
                  ? summary.total > 0
                    ? formatNumber(summary.total)
                    : "No deploys"
                  : undefined}
              </Stat>
              <Stat
                label="Weeks with a deploy"
                detail={summary ? `of ${formatNumber(summary.weeks)}` : undefined}
              >
                {summary ? formatNumber(summary.activeWeeks) : undefined}
              </Stat>
              <Stat
                label="Longest gap"
                detail={
                  summary?.longestGap
                    ? formatDayRange(summary.longestGap.from, summary.longestGap.to, locales)
                    : undefined
                }
                onHover={summary?.longestGap ? setShowGap : undefined}
              >
                {summary ? (
                  summary.longestGap ? (
                    <>
                      {formatNumber(summary.longestGap.days)} day
                      {summary.longestGap.days === 1 ? "" : "s"}
                    </>
                  ) : (
                    // No deploys yet, or something went live every day.
                    <span className="text-text-dimmed">None</span>
                  )
                ) : undefined}
              </Stat>
              <Stat
                label="Failed"
                detail={summary?.total ? `of ${formatNumber(summary.total)}` : undefined}
              >
                {summary ? (
                  failedHref && summary.failed > 0 ? (
                    <Link to={failedHref} className="text-text-link hover:text-text-link-hover">
                      {formatNumber(summary.failed)}
                    </Link>
                  ) : (
                    formatNumber(summary.failed)
                  )
                ) : undefined}
              </Stat>
            </div>
            <DeployGridLegend />
          </div>
        </>
      ) : null}
    </section>
  );
}

/**
 * Reads the grid's data from its resource route once the grid is on screen: a plain fetch, not
 * the page loader or a fetcher, because the deployments list polls and would reload it each time.
 * Nothing is asked for while the grid is hidden, since this only runs when the band is mounted.
 */
function useDeploymentActivity(
  /** The viewer's saved time zone: the days are theirs, so a change reads the counts again. */
  timeZone: string
) {
  const organization = useOrganization();
  const project = useProject();
  const environment = useEnvironment();
  const resource = `/resources${v3EnvironmentPath(organization, project, environment)}/deployments/activity`;
  const [loaded, setLoaded] = useState<{ resource: string; data: ActivityData | null }>();

  useEffect(() => {
    let current = true;
    fetch(resource)
      .then((response) => (response.ok ? (response.json() as Promise<ActivityData>) : null))
      .then((data) => {
        if (current) setLoaded({ resource, data });
      })
      .catch(() => {
        if (current) setLoaded({ resource, data: null });
      });
    return () => {
      current = false;
    };
  }, [resource, timeZone]);

  const loadDay = useCallback<LoadDay>(
    (day) =>
      fetch(`${resource}?day=${day}`)
        .then((response) =>
          response.ok ? (response.json() as Promise<{ deployments: DayDeployment[] }>) : null
        )
        .then((data) => data?.deployments ?? []),
    [resource]
  );

  return {
    /** Undefined while loading, null when it couldn't be read. */
    data: loaded?.resource === resource ? loaded.data : undefined,
    loadDay,
    /** Which environment's activity this is. */
    resource,
  };
}

/* Opening and closing the band, after Emil Kowalski's animation guidance: ease-out both ways, since
 * a quick start is what makes it answer the click; 300ms at most; the close quicker than the open;
 * and the figures fade out faster than the band folds, so they're gone before much of them is cut
 * off. The height has to move because the list under the band moves with it.
 *
 * CSS transitions rather than framer-motion: a CSS transition turns back smoothly from wherever it
 * is, and framer-motion 10 can jump a height animation straight to its end when it starts
 * alongside a layout update elsewhere on the page. */

/** The drawer curve from Vaul: a quick start and a long, soft landing. */
const EASE_OUT = "cubic-bezier(0.32, 0.72, 0, 1)";
const OPEN = `grid-template-rows 300ms ${EASE_OUT}, opacity 300ms ${EASE_OUT}`;
const CLOSE = `grid-template-rows 200ms ${EASE_OUT}, opacity 120ms ${EASE_OUT}`;
/** With reduced motion the band doesn't move: it's there at once and fades in. */
const OPEN_REDUCED = `opacity 200ms ${EASE_OUT}`;

function bandTransition({
  open,
  instant,
  reduceMotion,
}: {
  open: boolean;
  instant: boolean;
  reduceMotion: boolean;
}) {
  if (instant) return "none";
  if (open) return reduceMotion ? OPEN_REDUCED : OPEN;
  return reduceMotion ? "none" : CLOSE;
}

/**
 * The grid above the deployments list, on this environment's real data. It opens and closes
 * rather than appearing; the band stays mounted while it closes, then unmounts, so nothing is
 * read while it's hidden. A switch that changes direction mid-way turns back from where it is.
 */
export function DeploymentsActivityBand({
  open,
  instant = false,
  timeZone,
}: {
  open: boolean;
  /** Open or close at once, without the animation: for a switch flipped from the keyboard. */
  instant?: boolean;
  /** The time zone the list's own day filter uses. */
  timeZone: string;
}) {
  const reduceMotion = usePrefersReducedMotion();
  const heightMoves = !instant && !reduceMotion;
  // Mounted as soon as it opens; when it closes, kept until the height has finished moving.
  const [mounted, setMounted] = useState(open);
  if (open !== mounted && (open || !heightMoves)) setMounted(open);

  return (
    <div
      // A row going from 0fr to 1fr grows to the band's own height, without measuring it, and
      // follows the band if its height changes on the way.
      className="grid flex-none grid-cols-1"
      style={{
        gridTemplateRows: open ? "1fr" : "0fr",
        opacity: open ? 1 : 0,
        transition: bandTransition({ open, instant, reduceMotion }),
      }}
      onTransitionEnd={(event) => {
        if (
          !open &&
          event.target === event.currentTarget &&
          event.propertyName === "grid-template-rows"
        ) {
          setMounted(false);
        }
      }}
    >
      <div className="min-h-0 overflow-hidden">
        {mounted ? <EnvironmentActivityBand timeZone={timeZone} /> : null}
      </div>
    </div>
  );
}

/** Today in the viewer's time zone, for drawing the empty grid before the data says so. */
function todayIn(timeZone: string) {
  try {
    return calendarDayIn(timeZone);
  } catch {
    // A name this browser doesn't know; the server falls back to UTC for those too.
    return calendarDayIn("UTC");
  }
}

function EnvironmentActivityBand({ timeZone }: { timeZone: string }) {
  const { data, loadDay, resource } = useDeploymentActivity(timeZone);
  const { search, pathname } = useOptimisticLocation();
  const selectedDay = new URLSearchParams(search).get("day") ?? undefined;

  if (data === null) return null;

  /** The list's URL with the day filter set, or cleared when that day is already the filter. */
  const dayHref = (day: string) => {
    const params = new URLSearchParams(search);
    params.delete("page");
    if (day === selectedDay) params.delete("day");
    else params.set("day", day);
    return `${pathname}?${params.toString()}`;
  };

  const failed = new URLSearchParams(search);
  failed.delete("page");
  failed.delete("day");
  failed.delete("statuses");
  failed.append("statuses", "FAILED");
  failed.append("statuses", "TIMED_OUT");

  return (
    <DeployActivityBand
      // Another environment or time zone is a new set of days: drop the hover cards the grid has
      // kept, and any still being read. Keyed on these rather than the data, so the skeleton
      // becomes the band without remounting.
      key={`${resource} ${timeZone}`}
      today={data?.today ?? todayIn(timeZone)}
      days={data?.days}
      loadDay={loadDay}
      selectedDay={selectedDay}
      dayHref={dayHref}
      failedHref={`${pathname}?${failed.toString()}`}
    />
  );
}
