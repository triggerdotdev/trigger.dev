import { describe, expect, it } from "vitest";
import { isRunOrDescendant, isSpanInRunScope } from "~/v3/eventRepository/spanRunScope.server";

type Row = {
  id: string;
  friendlyId: string;
  parentTaskRunId: string | null;
  depth: number;
  runtimeEnvironmentId: string;
};

// root -> child -> grandchild, root -> sibling, plus a run in another environment.
const rows: Row[] = [
  {
    id: "r0",
    friendlyId: "run_root",
    parentTaskRunId: null,
    depth: 0,
    runtimeEnvironmentId: "env",
  },
  {
    id: "r1",
    friendlyId: "run_child",
    parentTaskRunId: "r0",
    depth: 1,
    runtimeEnvironmentId: "env",
  },
  {
    id: "r2",
    friendlyId: "run_gchild",
    parentTaskRunId: "r1",
    depth: 2,
    runtimeEnvironmentId: "env",
  },
  { id: "r3", friendlyId: "run_sib", parentTaskRunId: "r0", depth: 1, runtimeEnvironmentId: "env" },
  {
    id: "r4",
    friendlyId: "run_away",
    parentTaskRunId: "r1",
    depth: 2,
    runtimeEnvironmentId: "env2",
  },
];

function storeOf(data: Row[]) {
  const lookups: unknown[] = [];
  const store = {
    findRun: async (where: Partial<Row>) => {
      lookups.push(where);
      return (
        data.find(
          (row) =>
            row.runtimeEnvironmentId === where.runtimeEnvironmentId &&
            (where.id === undefined || row.id === where.id) &&
            (where.friendlyId === undefined || row.friendlyId === where.friendlyId)
        ) ?? null
      );
    },
  };
  return { store: store as never, lookups };
}

const byFriendlyId = (friendlyId: string) => rows.find((row) => row.friendlyId === friendlyId)!;

describe("isRunOrDescendant", () => {
  it("accepts the run itself without a lookup", async () => {
    const { store, lookups } = storeOf(rows);
    expect(await isRunOrDescendant(byFriendlyId("run_child"), "run_child", store)).toBe(true);
    expect(lookups).toHaveLength(0);
  });

  it("accepts children and grandchildren", async () => {
    const { store } = storeOf(rows);
    expect(await isRunOrDescendant(byFriendlyId("run_root"), "run_child", store)).toBe(true);
    expect(await isRunOrDescendant(byFriendlyId("run_root"), "run_gchild", store)).toBe(true);
    expect(await isRunOrDescendant(byFriendlyId("run_child"), "run_gchild", store)).toBe(true);
  });

  it("rejects parents, siblings and their children", async () => {
    const { store } = storeOf(rows);
    expect(await isRunOrDescendant(byFriendlyId("run_child"), "run_root", store)).toBe(false);
    expect(await isRunOrDescendant(byFriendlyId("run_gchild"), "run_child", store)).toBe(false);
    expect(await isRunOrDescendant(byFriendlyId("run_child"), "run_sib", store)).toBe(false);
    expect(await isRunOrDescendant(byFriendlyId("run_sib"), "run_gchild", store)).toBe(false);
  });

  it("rejects an empty or unknown run id", async () => {
    const { store } = storeOf(rows);
    expect(await isRunOrDescendant(byFriendlyId("run_root"), "", store)).toBe(false);
    expect(await isRunOrDescendant(byFriendlyId("run_root"), "run_missing", store)).toBe(false);
  });

  it("only looks up runs in the run's environment", async () => {
    const { store } = storeOf(rows);
    expect(await isRunOrDescendant(byFriendlyId("run_child"), "run_away", store)).toBe(false);
  });

  it("stops at the run's depth on a malformed parent chain", async () => {
    const looped: Row[] = [
      { id: "a", friendlyId: "run_a", parentTaskRunId: "b", depth: 3, runtimeEnvironmentId: "env" },
      { id: "b", friendlyId: "run_b", parentTaskRunId: "a", depth: 3, runtimeEnvironmentId: "env" },
    ];
    const { store, lookups } = storeOf(looped);
    const scope = { id: "z", friendlyId: "run_z", depth: 1, runtimeEnvironmentId: "env" };
    expect(await isRunOrDescendant(scope, "run_a", store)).toBe(false);
    expect(lookups.length).toBeLessThanOrEqual(3);
  });
});

describe("isSpanInRunScope", () => {
  // Spans by id: the child run's span, a span written for a reused run under it, a log under that,
  // and spans of the root run.
  const spans: Record<string, { runId: string; parentId: string | null }> = {
    rootSpan: { runId: "run_root", parentId: null },
    rootLog: { runId: "run_root", parentId: "rootSpan" },
    childSpan: { runId: "run_child", parentId: "rootSpan" },
    reusedSpan: { runId: "run_reused", parentId: "childSpan" },
    reusedLog: { runId: "run_reused", parentId: "reusedSpan" },
    deepLog: { runId: "run_reused", parentId: "reusedLog" },
  };
  const getParentSpan = async (spanId: string) => spans[spanId];
  const child = byFriendlyId("run_child");

  it("accepts the run's own spans", async () => {
    const { store } = storeOf(rows);
    expect(await isSpanInRunScope(child, spans.childSpan, getParentSpan, store)).toBe(true);
  });

  it("accepts spans of another run that sit under one of the run's spans", async () => {
    const { store } = storeOf(rows);
    expect(await isSpanInRunScope(child, spans.reusedSpan, getParentSpan, store)).toBe(true);
    expect(await isSpanInRunScope(child, spans.reusedLog, getParentSpan, store)).toBe(true);
  });

  it("rejects spans of runs above the run", async () => {
    const { store } = storeOf(rows);
    expect(await isSpanInRunScope(child, spans.rootSpan, getParentSpan, store)).toBe(false);
    expect(await isSpanInRunScope(child, spans.rootLog, getParentSpan, store)).toBe(false);
  });

  it("follows at most the given number of parent spans", async () => {
    const { store } = storeOf(rows);
    expect(await isSpanInRunScope(child, spans.deepLog, getParentSpan, store)).toBe(false);
    expect(await isSpanInRunScope(child, spans.deepLog, getParentSpan, store, undefined, 3)).toBe(
      true
    );
  });
});
