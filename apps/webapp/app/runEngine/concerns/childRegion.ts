import type { WorkloadType } from "@trigger.dev/database";

type GroupRow = { masterQueue: string; workloadType: WorkloadType; hidden: boolean };

/**
 * The region a run passes down to its children, or undefined. Only a region the caller asked for
 * that resolved to a hidden microVM group is passed down: a hidden group can't be reached any
 * other way, so without this a child triggered with no region would leave it. Visible groups,
 * container groups and runs that reached microVMs by migration or an override pass nothing.
 */
export function childRegionFor(
  requestedRegion: string | undefined,
  masterQueue: string | undefined,
  groups: GroupRow[]
): string | undefined {
  if (!requestedRegion || !masterQueue) return undefined;
  const group = groups.find((g) => g.masterQueue === masterQueue);
  return group?.hidden && group.workloadType === "MICROVM" ? requestedRegion : undefined;
}

/**
 * The parent's region a child inherits, or undefined. A deployment with no compute template can't
 * start on a microVM, and the region may have no container lane to fall back to, so that child
 * keeps its default routing.
 */
export function inheritedRegionFor(
  parentChildRegion: string | undefined,
  templateKey: string | null | undefined
): string | undefined {
  return templateKey ? parentChildRegion : undefined;
}
