// @vitest-environment jsdom
import type * as RechartsModule from "recharts";
import { act, cloneElement, createElement, isValidElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChartConfiguration } from "../metrics/QueryWidget";
import { QueryResultsChart } from "./QueryResultsChart";

vi.mock("recharts", async (importOriginal) => {
  const actual = await importOriginal<typeof RechartsModule>();
  return {
    ...actual,
    ResponsiveContainer: ({ children }: { children: ReactNode }) =>
      isValidElement(children)
        ? cloneElement(children as React.ReactElement<any>, { width: 600, height: 300 })
        : null,
  };
});

const FIRST_BUCKET_MS = Date.parse("2026-12-01T00:00:00Z");
const HOUR_MS = 60 * 60 * 1000;

const rows = Array.from({ length: 24 }, (_, i) => ({
  bucket: new Date(FIRST_BUCKET_MS + i * HOUR_MS).toISOString(),
  completed: 60 + i,
  failed: 10 + (i % 5),
}));

const timeRange = {
  from: rows[0].bucket,
  to: rows[rows.length - 1].bucket,
};

function makeConfig(
  chartType: ChartConfiguration["chartType"],
  aggregation: ChartConfiguration["aggregation"],
  stacked: boolean
): ChartConfiguration {
  return {
    chartType,
    xAxisColumn: "bucket",
    yAxisColumns: ["completed", "failed"],
    groupByColumn: null,
    stacked,
    sortByColumn: null,
    sortDirection: "asc",
    aggregation,
    seriesColors: {},
  };
}

const roots: Array<{ root: Root; container: HTMLDivElement }> = [];

function mountChart(config: ChartConfiguration): HTMLDivElement {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      createElement(QueryResultsChart, {
        rows,
        columns: [],
        config,
        timeRange,
        fullLegend: true,
      })
    );
  });
  roots.push({ root, container });
  return container;
}

function getLegendText(container: HTMLDivElement): string {
  const legend = [...container.querySelectorAll("div")].find(
    (d) => d.className.includes("pt-4") && d.textContent?.includes("completed")
  );
  if (!legend) {
    throw new Error("Could not find legend container");
  }
  return legend.textContent ?? "";
}

function hoverChart(container: HTMLDivElement): void {
  const target = container.querySelector("svg.recharts-surface") ?? container.querySelector("svg");
  if (!target) {
    throw new Error("Could not find chart SVG element");
  }
  act(() => {
    for (const type of ["mouseenter", "mouseover", "mousemove"]) {
      target.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: 300, clientY: 100 }));
    }
  });
}

afterEach(() => {
  while (roots.length > 0) {
    const entry = roots.pop()!;
    act(() => {
      entry.root.unmount();
    });
    entry.container.remove();
  }
});

describe("QueryResultsChart legend hover header", () => {
  it.each(["line", "bar"] as const)(
    "shows only the hovered timestamp without the average header on unstacked %s charts",
    (chartType) => {
      const container = mountChart(makeConfig(chartType, "avg", false));

      const restText = getLegendText(container);
      expect(restText).toContain("completed");
      expect(restText).toContain("failed");
      expect(restText).not.toContain("Average");
      expect(restText).not.toMatch(/Dec 1, 2026/);

      hoverChart(container);

      const hoverText = getLegendText(container);
      expect(hoverText).toMatch(/Dec \d+, 2026, \d{2}:\d{2}/);
      expect(hoverText).not.toContain("Average");
    }
  );

  it("keeps the resting Sum label and hovered aggregate value on unstacked sum charts", () => {
    const container = mountChart(makeConfig("line", "sum", false));

    const restText = getLegendText(container);
    expect(restText).toContain("Sum");

    hoverChart(container);

    const hoverText = getLegendText(container);
    expect(hoverText).toMatch(/Dec \d+, 2026, \d{2}:\d{2}/);
    expect(hoverText).toContain("2,002");
  });

  it("keeps the Average header at rest on stacked avg charts with multiple series", () => {
    const container = mountChart(makeConfig("bar", "avg", true));

    const restText = getLegendText(container);
    expect(restText).toContain("Average");
  });
});
