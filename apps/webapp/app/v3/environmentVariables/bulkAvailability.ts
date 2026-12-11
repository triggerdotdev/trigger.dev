import type { RuntimeEnvironmentType } from "@trigger.dev/database";
import type { EnvironmentVariableAvailability } from "./availability";
import {
  availabilityFilterLabels,
  type AvailabilityFilter,
  type AvailabilityReading,
} from "./availabilityView";

/** In the order the dialog lists them. */
export const AVAILABILITY_CHOICES = [
  "runs",
  "builds",
  "runs-and-builds",
] as const satisfies readonly AvailabilityFilter[];

export function availabilityForChoice(choice: AvailabilityFilter): EnvironmentVariableAvailability {
  return { runs: choice !== "builds", builds: choice !== "runs" };
}

type AvailabilityOutcome =
  | "change"
  | "developmentRuns"
  | "unchanged"
  | "skippedVault"
  | "skippedDevelopment";

export type AvailabilityCounts = Record<AvailabilityOutcome, number>;

/** Development has no builds: its values are only ever given runs ("developmentRuns"). */
export function availabilityOutcome(
  value: {
    inVault: boolean;
    environmentType: RuntimeEnvironmentType;
    reading: AvailabilityReading;
  },
  choice: AvailabilityFilter
): AvailabilityOutcome {
  if (value.inVault) return "skippedVault";
  if (value.environmentType === "DEVELOPMENT") {
    if (choice === "builds") return "skippedDevelopment";
    return value.reading === "runs" ? "unchanged" : "developmentRuns";
  }
  return value.reading === choice ? "unchanged" : "change";
}

export function isChange(outcome: AvailabilityOutcome) {
  return outcome === "change" || outcome === "developmentRuns";
}

export function emptyAvailabilityCounts(): AvailabilityCounts {
  return { change: 0, developmentRuns: 0, unchanged: 0, skippedVault: 0, skippedDevelopment: 0 };
}

export function bulkAvailabilityPlan(
  rows: Array<{
    availability: AvailabilityReading;
    vaultHosts?: string[];
    environment: { type: RuntimeEnvironmentType };
  }>,
  choice: AvailabilityFilter
): AvailabilityCounts {
  const plan = emptyAvailabilityCounts();
  for (const row of rows) {
    plan[
      availabilityOutcome(
        {
          inVault: row.vaultHosts !== undefined,
          environmentType: row.environment.type,
          reading: row.availability,
        },
        choice
      )
    ]++;
  }
  return plan;
}

export function changedCount(counts: AvailabilityCounts) {
  return counts.change + counts.developmentRuns;
}

export function countValues(count: number) {
  return `${count} ${count === 1 ? "value" : "values"}`;
}

/** `changes` are what the action does; `others` what it leaves as it is. */
export function availabilitySummary(
  counts: AvailabilityCounts,
  choice: AvailabilityFilter,
  tense: "preview" | "done"
) {
  const [set, skip] = tense === "preview" ? ["Sets", "Skips"] : ["Set", "Skipped"];
  const label = availabilityFilterLabels[choice];
  const changed = changedCount(counts);
  const changes =
    changed === 0
      ? ["Nothing to change."]
      : choice === "runs" || counts.developmentRuns === 0
        ? [`${set} ${countValues(changed)} to ${label}.`]
        : [
            ...(counts.change > 0 ? [`${set} ${countValues(counts.change)} to ${label}.`] : []),
            `${set} ${countValues(counts.developmentRuns)} in Development to Runs, as Development has no builds.`,
          ];
  const others = [
    ...(tense === "preview" && counts.unchanged > 0
      ? [`${countValues(counts.unchanged)} ${counts.unchanged === 1 ? "is" : "are"} already set.`]
      : []),
    ...(counts.skippedVault > 0
      ? [
          `${skip} ${countValues(counts.skippedVault)} in Secret Proxy, which ${
            counts.skippedVault === 1 ? "is" : "are"
          } available in runs only.`,
        ]
      : []),
    ...(counts.skippedDevelopment > 0
      ? [`${skip} ${countValues(counts.skippedDevelopment)} in Development, which has no builds.`]
      : []),
  ];
  return { changes, others };
}
