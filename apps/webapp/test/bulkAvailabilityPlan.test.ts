import { describe, expect, test } from "vitest";
import {
  availabilitySummary,
  bulkAvailabilityPlan,
  emptyAvailabilityCounts,
} from "~/v3/environmentVariables/bulkAvailability";

const production = { type: "PRODUCTION" as const };
const development = { type: "DEVELOPMENT" as const };

describe("bulkAvailabilityPlan", () => {
  test("counts each selected row by what the choice does to it", () => {
    const plan = bulkAvailabilityPlan(
      [
        { availability: "runs-and-builds", environment: production },
        { availability: "builds", environment: production },
        { availability: "runs", environment: production, vaultHosts: [] },
        { availability: "none", environment: development },
        { availability: "runs", environment: development },
      ],
      "builds"
    );

    expect(plan).toEqual({
      change: 1,
      developmentRuns: 0,
      unchanged: 1,
      skippedVault: 1,
      skippedDevelopment: 2,
    });
  });

  test("gives Development values runs for Runs & builds", () => {
    const plan = bulkAvailabilityPlan(
      [
        { availability: "runs", environment: production },
        { availability: "none", environment: development },
        { availability: "runs", environment: development },
      ],
      "runs-and-builds"
    );

    expect(plan).toEqual({
      ...emptyAvailabilityCounts(),
      change: 1,
      developmentRuns: 1,
      unchanged: 1,
    });
  });
});

describe("availabilitySummary", () => {
  test("previews the change, the values already set, and the skips", () => {
    const counts = {
      change: 2,
      developmentRuns: 1,
      unchanged: 1,
      skippedVault: 1,
      skippedDevelopment: 0,
    };

    expect(availabilitySummary(counts, "runs-and-builds", "preview")).toEqual({
      changes: [
        "Sets 2 values to Runs & builds.",
        "Sets 1 value in Development to Runs, as Development has no builds.",
      ],
      others: [
        "1 value is already set.",
        "Skips 1 value in Secret Proxy, which is available in runs only.",
      ],
    });
  });

  test("reports what was done without the values already set", () => {
    const counts = { ...emptyAvailabilityCounts(), change: 1, unchanged: 3, skippedDevelopment: 2 };

    expect(availabilitySummary(counts, "builds", "done")).toEqual({
      changes: ["Set 1 value to Builds."],
      others: ["Skipped 2 values in Development, which has no builds."],
    });
  });

  test("says nothing changes when every value is already set or skipped", () => {
    const counts = { ...emptyAvailabilityCounts(), unchanged: 2, skippedVault: 2 };

    expect(availabilitySummary(counts, "runs", "preview").changes).toEqual(["Nothing to change."]);
  });
});
