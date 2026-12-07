import { parseWorkerQueue } from "@trigger.dev/core/v3/runEngineWorker";

export type RunRuntime = "microvm" | "container";

/**
 * The runtime a run executes on, exposed to the task as `TRIGGER_RUNTIME`.
 *
 * The managed supervisor starting the attempt stamps its own lane, which is the truth even on a
 * shared `any` lane. Older supervisors don't stamp, so a v2 queue's compute or container compat
 * is the fallback (it already reflects a template fallback, which rewrites the queue). An `any`
 * or legacy queue with no stamp leaves the runtime unset: the worker group can mix runtimes.
 */
export function runRuntimeFor(
  workerLane: string | undefined,
  workerQueue: string | null | undefined
): RunRuntime | undefined {
  if (workerLane === "microvm" || workerLane === "container") return workerLane;
  const compat = compatOf(workerQueue);
  if (compat === "compute") return "microvm";
  if (compat === "container") return "container";
  return undefined;
}

function compatOf(workerQueue: string | null | undefined) {
  if (!workerQueue) return undefined;
  try {
    const queue = parseWorkerQueue(workerQueue);
    return queue.version === "legacy" ? undefined : queue.compat;
  } catch {
    return undefined;
  }
}
