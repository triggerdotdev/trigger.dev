import { describe, it, expect } from "vitest";
import { resolveComputeMigration } from "~/runEngine/concerns/computeMigration.server";
import {
  enqueueFastPathAfterMigration,
  resolveEnqueueFastPath,
} from "~/runEngine/concerns/enqueueFastPath.server";
import { FeatureFlagCatalog } from "~/v3/featureFlags";

const runIds = Array.from({ length: 5000 }, (_, i) => `run_${(i * 2654435761).toString(36)}${i}`);

const base = {
  workerGroupEnabled: false,
  masterQueue: "us-east-1" as string | undefined,
  runId: "run_x",
  orgFeatureFlags: null as Record<string, unknown> | null,
  flags: undefined as { enqueueFastPathRollout?: Record<string, number> } | undefined,
};

const atPercentage = (runId: string, percentage: number) =>
  resolveEnqueueFastPath({
    ...base,
    runId,
    flags: { enqueueFastPathRollout: { "us-east-1": percentage } },
  }).enabled;

describe("resolveEnqueueFastPath", () => {
  it("follows the worker group when nothing else is set", () => {
    expect(resolveEnqueueFastPath(base)).toEqual({ enabled: false, source: "off" });
    expect(resolveEnqueueFastPath({ ...base, workerGroupEnabled: true })).toEqual({
      enabled: true,
      source: "workerGroup",
    });
  });

  it("an org override wins in both directions", () => {
    expect(
      resolveEnqueueFastPath({ ...base, orgFeatureFlags: { enqueueFastPathEnabled: true } })
    ).toEqual({ enabled: true, source: "override" });
    expect(
      resolveEnqueueFastPath({
        ...base,
        workerGroupEnabled: true,
        flags: { enqueueFastPathRollout: { "us-east-1": 100 } },
        orgFeatureFlags: { enqueueFastPathEnabled: false },
      })
    ).toEqual({ enabled: false, source: "override" });
  });

  it("ignores an override that is not a real boolean", () => {
    expect(
      resolveEnqueueFastPath({ ...base, orgFeatureFlags: { enqueueFastPathEnabled: "true" } })
    ).toEqual({ enabled: false, source: "off" });
  });

  it("uses the percentage for the run's own master queue only", () => {
    const flags = { enqueueFastPathRollout: { "eu-central-1": 100 } };
    expect(resolveEnqueueFastPath({ ...base, flags }).enabled).toBe(false);
    expect(resolveEnqueueFastPath({ ...base, masterQueue: "eu-central-1", flags })).toEqual({
      enabled: true,
      source: "rollout",
    });
    expect(resolveEnqueueFastPath({ ...base, masterQueue: undefined, flags }).enabled).toBe(false);
  });

  it("lets a percentage override the worker group's setting in both directions", () => {
    // run_x is in bucket 52.
    expect(
      resolveEnqueueFastPath({
        ...base,
        workerGroupEnabled: true,
        flags: { enqueueFastPathRollout: { "us-east-1": 10 } },
      })
    ).toEqual({ enabled: false, source: "notSelected" });
    expect(
      resolveEnqueueFastPath({
        ...base,
        workerGroupEnabled: true,
        flags: { enqueueFastPathRollout: { "us-east-1": 0 } },
      })
    ).toEqual({ enabled: false, source: "notSelected" });
    expect(
      resolveEnqueueFastPath({ ...base, flags: { enqueueFastPathRollout: { "us-east-1": 60 } } })
    ).toEqual({ enabled: true, source: "rollout" });
  });

  it("selects about the configured share of runs", () => {
    expect(runIds.filter((runId) => atPercentage(runId, 100))).toHaveLength(runIds.length);
    const share = runIds.filter((runId) => atPercentage(runId, 10)).length / runIds.length;
    expect(share).toBeGreaterThan(0.07);
    expect(share).toBeLessThan(0.13);
  });

  it("keeps the same buckets for known run ids", () => {
    // Buckets 55 and 74. A change here moves runs in or out of every rollout step.
    expect([
      atPercentage("run_pinnedbucket1", 55),
      atPercentage("run_pinnedbucket1", 56),
      atPercentage("run_pinnedbucket2", 74),
      atPercentage("run_pinnedbucket2", 75),
    ]).toEqual([false, true, false, true]);
  });
});

describe("enqueueFastPathAfterMigration", () => {
  // A run moved to a compute backing.
  const migrate = (baseEnableFastPath: boolean, backingEnableFastPath: boolean) =>
    resolveComputeMigration({
      baseWorkerQueue: "us-east-1",
      baseEnableFastPath,
      region: "us-east-1",
      backing: { workerQueue: "us-east-1-next", enableFastPath: backingEnableFastPath },
      envType: "PRODUCTION",
      environmentCompat: "compute",
      templateKey: "template",
      planType: "free",
      orgId: "org_x",
      orgFeatureFlags: {},
      flags: undefined,
    });
  const override = (enabled: boolean) =>
    resolveEnqueueFastPath({ ...base, orgFeatureFlags: { enqueueFastPathEnabled: enabled } });
  const after = (
    decision: ReturnType<typeof resolveEnqueueFastPath>,
    migrated: ReturnType<typeof migrate>,
    flags?: { enqueueFastPathRollout?: Record<string, number> }
  ) => enqueueFastPathAfterMigration(decision, migrated, { runId: "run_x", flags });

  it("keeps an org override of false for a run moved to compute", () => {
    expect(after(override(false), migrate(false, true))).toEqual({
      enabled: false,
      source: "override",
    });
  });

  it("does not let an org override of true turn the fast path on in a backing group that has it off", () => {
    expect(after(override(true), migrate(true, false))).toEqual({
      enabled: false,
      source: "computeBacking",
    });
  });

  it("lets the backing group's percentage override its setting for a run moved to compute", () => {
    const decision = resolveEnqueueFastPath(base);
    expect(
      after(decision, migrate(decision.enabled, true), {
        enqueueFastPathRollout: { "us-east-1-next": 0 },
      })
    ).toEqual({ enabled: false, source: "computeBacking" });
  });

  it("uses the backing group's setting for a run moved to compute without an override", () => {
    const decision = resolveEnqueueFastPath(base);
    expect(after(decision, migrate(decision.enabled, true))).toEqual({
      enabled: true,
      source: "computeBacking",
    });
  });
});

describe("enqueue fast path flag schemas", () => {
  it("refuses values that only look like a percentage or a boolean", () => {
    expect(FeatureFlagCatalog.enqueueFastPathRollout.safeParse({ "us-east-1": true }).success).toBe(
      false
    );
    expect(FeatureFlagCatalog.enqueueFastPathEnabled.safeParse("false").success).toBe(false);
  });
});
