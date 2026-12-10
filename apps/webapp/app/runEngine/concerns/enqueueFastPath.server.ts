import { hashBucket } from "~/utils/computeBucket";

/** Subset of the global flags snapshot this resolver reads. */
type EnqueueFastPathFlags = {
  enqueueFastPathRollout?: Record<string, number>;
};

/** Which rule decided whether a run may take the enqueue fast path. */
type EnqueueFastPathSource =
  | "override"
  | "workerGroup"
  | "rollout"
  | "notSelected"
  | "computeBacking"
  | "off";

export type EnqueueFastPathDecision = { enabled: boolean; source: EnqueueFastPathSource };

/**
 * Whether a deployed run may take the enqueue fast path. Precedence: the org's
 * `enqueueFastPathEnabled` override (both directions), then the rollout percentage set for the
 * run's worker group, then the worker group's `enableFastPath`. A percentage entry overrides the
 * worker group's setting in both directions, so it can ramp a group up or down.
 *
 * The percentage picks runs, not orgs, so one large org cannot dominate a step. It sets
 * eligibility only: an eligible run still takes the normal path when its queue already has
 * runs waiting, so the share that takes the fast path can be lower than the percentage.
 * Hashing the run id keeps the choice reproducible: the same run always gets the same answer.
 */
export function resolveEnqueueFastPath({
  workerGroupEnabled,
  masterQueue,
  runId,
  orgFeatureFlags,
  flags,
}: {
  workerGroupEnabled: boolean;
  masterQueue: string | undefined;
  runId: string;
  orgFeatureFlags: Record<string, unknown> | null | undefined;
  flags: EnqueueFastPathFlags | undefined;
}): EnqueueFastPathDecision {
  const override = orgFeatureFlags?.["enqueueFastPathEnabled"];
  if (override === false || override === true) return { enabled: override, source: "override" };

  return groupDecision({ workerGroupEnabled, masterQueue, runId, flags });
}

function groupDecision({
  workerGroupEnabled,
  masterQueue,
  runId,
  flags,
}: {
  workerGroupEnabled: boolean;
  masterQueue: string | undefined;
  runId: string;
  flags: EnqueueFastPathFlags | undefined;
}): EnqueueFastPathDecision {
  const percentage = masterQueue ? flags?.enqueueFastPathRollout?.[masterQueue] : undefined;
  if (percentage === undefined) {
    return workerGroupEnabled
      ? { enabled: true, source: "workerGroup" }
      : { enabled: false, source: "off" };
  }
  if (hashBucket(`enqueueFastPath:${runId}`) < percentage) {
    return { enabled: true, source: "rollout" };
  }
  return { enabled: false, source: "notSelected" };
}

/**
 * The decision for a run after compute migration. A run moved to a compute backing group is
 * decided by that group: its rollout percentage if it has one, otherwise its `enableFastPath`.
 * An org override of false still turns the fast path off there, but an override of true does not
 * turn it on in a backing group that has it off. A run placed on a compute lane by worker queue
 * compatibility alone is not moved, so it keeps the decision for its base worker queue.
 */
export function enqueueFastPathAfterMigration(
  decision: EnqueueFastPathDecision,
  migrated: { workerQueue: string | undefined; enableFastPath: boolean; compute?: true },
  { runId, flags }: { runId: string; flags: EnqueueFastPathFlags | undefined }
): EnqueueFastPathDecision {
  if (decision.source === "override" && !decision.enabled) return decision;
  if (!migrated.compute) return decision;
  const backing = groupDecision({
    workerGroupEnabled: migrated.enableFastPath,
    masterQueue: migrated.workerQueue,
    runId,
    flags,
  });
  return { enabled: backing.enabled, source: "computeBacking" };
}
