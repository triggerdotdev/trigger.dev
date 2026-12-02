import { describe, expect, it } from "vitest";
import {
  allRunWithoutAsking,
  areaSubmission,
  areaSummary,
  filterAreas,
  type ConfirmationMode,
} from "~/utils/mcpConfirmationArea";

const tool = (title: string, name: string, mode: ConfirmationMode = "ask") => ({
  title,
  name,
  mode,
});

const areas = [
  {
    area: "alerts",
    tools: [tool("Create alert", "create_alert"), tool("Stop alert", "stop_alert")],
  },
  { area: "runs", tools: [tool("Cancel run", "cancel_run"), tool("Replay run", "replay_run")] },
];

const modes = (...list: ConfirmationMode[]) => list.map((mode) => ({ mode }));

describe("filterAreas", () => {
  it.each([
    { name: "by title", query: "STOP", expected: [["alerts", ["stop_alert"]]] },
    { name: "by title only", query: "cancel run", expected: [["runs", ["cancel_run"]]] },
    { name: "by tool name only", query: "cancel_run", expected: [["runs", ["cancel_run"]]] },
    {
      name: "case-insensitive and trimmed",
      query: "  Replay_Run ",
      expected: [["runs", ["replay_run"]]],
    },
    {
      name: "drops areas without a match",
      query: "alert",
      expected: [["alerts", ["create_alert", "stop_alert"]]],
    },
    { name: "no match", query: "zzz", expected: [] },
  ])("$name", ({ query, expected }) => {
    expect(filterAreas(areas, query).map((a) => [a.area, a.tools.map((t) => t.name)])).toEqual(
      expected
    );
  });

  it("keeps everything for a blank query", () => {
    expect(filterAreas(areas, "  ")).toEqual(areas);
  });
});

describe("area and tool summaries", () => {
  it.each([
    { modes: modes("ask", "ask"), text: "All ask first", all: false },
    { modes: modes("skip", "ask", "skip"), text: "2 of 3 run without asking", all: false },
    { modes: modes("skip", "skip"), text: "All run without asking", all: true },
    { modes: modes(), text: "All ask first", all: false },
  ])("$text", ({ modes, text, all }) => {
    expect(areaSummary(modes)).toBe(text);
    expect(allRunWithoutAsking(modes)).toBe(all);
  });

  it("submits every tool of the area with its revision, not only the filtered ones", () => {
    const area = {
      area: "runs",
      tools: [
        { name: "cancel_run", revision: "" },
        { name: "replay_run", revision: "2026-01-01T00:00:00.000Z" },
      ],
    };
    expect(areaSubmission(area, true)).toEqual({
      intent: "setAreaConfirmation",
      area: "runs",
      to: "skip",
      revisions: '{"cancel_run":"","replay_run":"2026-01-01T00:00:00.000Z"}',
    });
    expect(areaSubmission(area, false).to).toBe("ask");
  });
});
