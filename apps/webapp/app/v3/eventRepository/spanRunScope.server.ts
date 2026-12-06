import type { ReadClient, RunStore } from "@internal/run-store";

type ScopeRun = {
  id: string;
  friendlyId: string;
  depth: number;
  runtimeEnvironmentId: string;
};

const PARENT_SELECT = { select: { parentTaskRunId: true, depth: true } } as const;

// A run's spans are its own and those of the runs it triggered, at any depth.
export async function isRunOrDescendant(
  run: ScopeRun,
  spanRunId: string,
  store: Pick<RunStore, "findRun">,
  client?: ReadClient
): Promise<boolean> {
  if (spanRunId === run.friendlyId) return true;
  if (!spanRunId) return false;

  let current = await store.findRun(
    { friendlyId: spanRunId, runtimeEnvironmentId: run.runtimeEnvironmentId },
    PARENT_SELECT,
    client
  );

  // Each hop moves one level up, so the walk stops once it reaches the run's depth.
  for (let hops = (current?.depth ?? 0) - run.depth; current && hops > 0; hops--) {
    if (!current.parentTaskRunId) return false;
    if (current.parentTaskRunId === run.id) return true;

    current = await store.findRun(
      { id: current.parentTaskRunId, runtimeEnvironmentId: run.runtimeEnvironmentId },
      PARENT_SELECT,
      client
    );
  }

  return false;
}

type ScopeSpan = { runId: string; parentId: string | null };

// Spans written for a reused run (cached or debounced triggers) carry that run's id but sit under
// the waiting run's span, so a span also belongs to the run when a close parent span does.
export async function isSpanInRunScope(
  run: ScopeRun,
  span: ScopeSpan,
  getParentSpan: (spanId: string) => Promise<ScopeSpan | undefined>,
  store: Pick<RunStore, "findRun">,
  client?: ReadClient,
  maxParentHops = 2
): Promise<boolean> {
  let current: ScopeSpan | undefined = span;

  for (let hop = 0; current; hop++) {
    if (await isRunOrDescendant(run, current.runId, store, client)) return true;
    if (!current.parentId || hop >= maxParentHops) return false;
    current = await getParentSpan(current.parentId);
  }

  return false;
}
