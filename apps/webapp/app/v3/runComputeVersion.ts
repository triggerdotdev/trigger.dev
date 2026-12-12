export type RunComputeVersion = "v1" | "v2";

/** The Compute version row for a run: v1 on the container lane, v2 on the microVM lane, none if unstamped. */
export function runComputeVersion(
  workerLane: string | null | undefined
): RunComputeVersion | undefined {
  return workerLane === "microvm" ? "v2" : workerLane === "container" ? "v1" : undefined;
}
