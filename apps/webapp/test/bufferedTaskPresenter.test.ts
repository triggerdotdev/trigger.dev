import { ClickHouse, TASK_RUN_INDEX, type TaskRunInsertArray } from "@internal/clickhouse";
import { clickhouseTest } from "@internal/testcontainers";
import { describe, expect } from "vitest";
import {
  type BufferedRunsActivity,
  BufferedTaskPresenter,
  RUNS_SERIES_KEY,
} from "~/presenters/v3/BufferedTaskPresenter.server";

const T0 = Date.UTC(2026, 10, 27, 12, 0, 0);

function row(
  runId: string,
  items: number,
  createdAt: number,
  task = "embed",
  bufferKey = ""
): TaskRunInsertArray {
  // prettier-ignore
  const r: TaskRunInsertArray = [
    "env_1", "org_1", "proj_1", runId, createdAt, createdAt, createdAt, "COMPLETED_SUCCESSFULLY",
    "PRODUCTION", `friendly_${runId}`, 1, "V2", task, `task/${task}`, "", "", null, null, null, null,
    null, null, 0, 0, 0, {}, {}, "", [], "1", "1", "1", "small-1x", "", "", 0, "", "", "", "", "", "",
    false, "1", 0, "", [], "", "", "", null, "", "", "", null, "", "", "", 0, "", "",
  ];
  r[TASK_RUN_INDEX.buffer_item_count] = items;
  r[TASK_RUN_INDEX.buffer_key] = bufferKey;
  return r;
}

describe("BufferedTaskPresenter", () => {
  clickhouseTest("sums items and counts runs in scope", async ({ clickhouseContainer }) => {
    const clickhouse = new ClickHouse({
      url: clickhouseContainer.getConnectionUrl(),
      logLevel: "error",
    });

    const [error] = await clickhouse.taskRuns.insertCompactArrays(
      [
        row("run_window_a", 100, T0 + 1_200, "embed", "acme"),
        row("run_window_b", 7, T0 + 5_300, "embed", "globex"),
        row("run_direct", 1, T0 + 6_000),
        // Another task, and a run outside the range: both left out.
        row("run_other_task", 50, T0, "other"),
        row("run_too_old", 9, T0 - 120_000),
      ],
      { params: { clickhouse_settings: { async_insert: 0 } } }
    );
    expect(error).toBeNull();

    const presenter = new BufferedTaskPresenter(clickhouse);
    const scope = {
      organizationId: "org_1",
      projectId: "proj_1",
      environmentId: "env_1",
      taskSlug: "embed",
      from: new Date(T0 - 60_000),
      to: new Date(T0 + 60_000),
    };

    expect(await presenter.getStats(scope)).toEqual({ items: 108, runs: 3, median: 7 });

    // Sizes 1 to 99 in buckets of 10, and full runs (100) on their own.
    const sizes = await presenter.getRunSizes(scope, 100);
    expect(sizes.buckets).toHaveLength(11);
    expect(sizes.buckets[0]).toEqual({ from: 1, to: 10, runs: 2 });
    expect(sizes.buckets[9]).toEqual({ from: 91, to: 99, runs: 0 });
    expect(sizes.buckets[10]).toEqual({ from: 100, to: 100, runs: 1 });

    const activity = await presenter.getRunsActivity(scope);
    expect(activity.series).toEqual([
      { key: "key0", bufferKey: "acme", runs: 1 },
      { key: "key1", bufferKey: "globex", runs: 1 },
      { key: "none", runs: 1 },
    ]);
    expect(totalRuns(activity)).toBe(3);

    // The buffer key filter narrows both to that key's runs.
    const acme = { ...scope, bufferKey: "acme" };
    expect(await presenter.getStats(acme)).toEqual({ items: 100, runs: 1, median: 100 });
    // Filtered to one key, the chart is one series.
    const acmeActivity = await presenter.getRunsActivity(acme);
    expect(acmeActivity.series).toEqual([{ key: RUNS_SERIES_KEY, runs: 1 }]);
    expect(totalRuns(acmeActivity)).toBe(1);
  });

  // Catches: a high-cardinality task drawing one color per key, or dropping the keys past the top.
  clickhouseTest(
    "stacks the top keys by runs, folds the rest into other, and keyless runs into none",
    async ({ clickhouseContainer }) => {
      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        logLevel: "error",
      });

      // Ten keys: key-n has n runs, so key-1 and key-2 fall outside the top 8. Items don't rank:
      // key-1's one run has the most items.
      const rows = Array.from({ length: 10 }, (_, k) =>
        Array.from({ length: k + 1 }, (_, i) =>
          row(
            `run_k${k + 1}_${i}`,
            k === 0 ? 1_000 : 5,
            T0 + k * 1_000 + i,
            "embed",
            `key-${k + 1}`
          )
        )
      ).flat();
      rows.push(row("run_direct", 1, T0 + 20_000), row("run_direct_2", 1, T0 + 21_000));
      const [error] = await clickhouse.taskRuns.insertCompactArrays(rows, {
        params: { clickhouse_settings: { async_insert: 0 } },
      });
      expect(error).toBeNull();

      const activity = await new BufferedTaskPresenter(clickhouse).getRunsActivity({
        organizationId: "org_1",
        projectId: "proj_1",
        environmentId: "env_1",
        taskSlug: "embed",
        from: new Date(T0 - 60_000),
        to: new Date(T0 + 60_000),
      });

      expect(activity.series.map((entry) => entry.bufferKey ?? entry.key)).toEqual([
        "key-10",
        "key-9",
        "key-8",
        "key-7",
        "key-6",
        "key-5",
        "key-4",
        "key-3",
        "other",
        "none",
      ]);
      expect(activity.series.at(-2)).toEqual({ key: "other", runs: 3 });
      expect(activity.series.at(-1)).toEqual({ key: "none", runs: 2 });
      expect(totalRuns(activity)).toBe(57);
    }
  );
});

function totalRuns({ data, series }: BufferedRunsActivity) {
  return data.reduce(
    (sum, point) => sum + series.reduce((inner, entry) => inner + (point[entry.key] ?? 0), 0),
    0
  );
}
