import {
  baseWorkerQueue,
  legacyScheduledWorkerQueue,
  scheduledWorkerQueue,
  WORKER_QUEUE_VERSION,
  type WorkerQueueClass,
} from "@trigger.dev/core/v3/workers";

export {
  baseWorkerQueue,
  regionForDisplay,
  SCHEDULED_WORKER_QUEUE_SUFFIX,
} from "@trigger.dev/core/v3/workers";

/** `TriggerSource` value used for runs originating from a schedule. */
const SCHEDULE_TRIGGER_SOURCE = "schedule";

/**
 * Pick the worker queue a run should be enqueued onto. Runs in a scheduled
 * lineage (`rootTriggerSource === "schedule"`, which propagates from a scheduled
 * root down to every descendant) route to a scheduled list when the split is
 * enabled. Legacy queues gain a suffix; v2 queues retain compatibility/channel.
 */
export function workerQueueForRun({
  workerQueue,
  rootTriggerSource,
  splitEnabled,
  version = "legacy",
}: {
  workerQueue: string;
  rootTriggerSource: string | undefined;
  splitEnabled: boolean;
  version?: "legacy" | typeof WORKER_QUEUE_VERSION;
}): string {
  if (!splitEnabled || rootTriggerSource !== SCHEDULE_TRIGGER_SOURCE) {
    return workerQueue;
  }

  // Legacy names are opaque, including names that happen to look like v2 queues.
  return version === WORKER_QUEUE_VERSION
    ? scheduledWorkerQueue(workerQueue)
    : legacyScheduledWorkerQueue(workerQueue);
}

/** Legacy class selection. This does not resolve or authorize v2 subscriptions. */
export function workerQueueForClass(
  masterQueue: string,
  queueClass: WorkerQueueClass | undefined
): string {
  if (queueClass === "scheduled") {
    return legacyScheduledWorkerQueue(masterQueue);
  }

  return masterQueue;
}

export function parseDisabledWorkerQueues(raw: string | undefined): Set<string> {
  return new Set(
    (raw ?? "")
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean)
  );
}

export function matchesDisabledWorkerQueue(
  workerQueue: string,
  disabledWorkerQueues: ReadonlySet<string>,
  version: "legacy" | typeof WORKER_QUEUE_VERSION = "legacy"
): boolean {
  if (disabledWorkerQueues.size === 0) {
    return false;
  }

  return (
    disabledWorkerQueues.has(workerQueue) ||
    (version === "legacy" && disabledWorkerQueues.has(baseWorkerQueue(workerQueue)))
  );
}
