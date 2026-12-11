import type { EnvironmentVariableAvailability } from "./availability";

/** "none" is only reachable in Development, for a stored "Builds only" value. */
export type AvailabilityReading = "runs-and-builds" | "runs" | "builds" | "none";

export function availabilityReading(
  availability: EnvironmentVariableAvailability
): AvailabilityReading {
  if (availability.runs) return availability.builds ? "runs-and-builds" : "runs";
  return availability.builds ? "builds" : "none";
}

const AVAILABILITY_FILTERS = ["runs-and-builds", "runs", "builds"] as const;
export type AvailabilityFilter = (typeof AVAILABILITY_FILTERS)[number];

export const availabilityFilterLabels: Record<AvailabilityFilter, string> = {
  "runs-and-builds": "Runs & builds",
  runs: "Runs",
  builds: "Builds",
};

export const availabilityLabels: Record<AvailabilityReading, string> = {
  ...availabilityFilterLabels,
  none: "Not used in Development",
};

export function parseAvailabilityFilter(
  value: string | null | undefined
): AvailabilityFilter | undefined {
  return AVAILABILITY_FILTERS.find((filter) => filter === value);
}
