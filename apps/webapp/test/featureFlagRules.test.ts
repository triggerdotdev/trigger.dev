import type { FeatureFlagRulesController } from "@trigger.dev/plugins";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as DbServerModule from "~/db.server";
import {
  FEATURE_FLAG,
  type FeatureFlagKey,
  FeatureFlagCatalog,
  GLOBAL_LOCKED_FLAGS,
  GRACED_FLAG_GROUPS,
  ORG_LOCKED_FLAGS,
  ruleEligibleFlagKeys,
  STORED_ONLY_FLAGS,
} from "~/v3/featureFlags";
import {
  refreshFeatureFlagGroups,
  setFeatureFlagRulesControllerForTests,
  validateFlagValue,
} from "~/v3/featureFlagRules.server";
import { flag, flags, orgFlags, resolveOrganizationFeatureFlags } from "~/v3/featureFlags.server";
import { overrideChange, overrideChanges, reportFlagChanges } from "~/v3/featureFlagWrites.server";
import { createSnapshotRolloutResolver } from "~/v3/utils/snapshotStoreRollout.server";
import { createWaitpointStoreEnabledResolver } from "~/v3/utils/waitpointStoreEnabled.server";
import syntheticFixture from "./fixtures/featureFlagRulesOrgs.json";

// FEATURE_FLAG_EXPORT=<file> runs the equivalence tests over a local export of real flag data, in the
// fixture's shape ({ globals: [{ key, value }], orgs: [{ id, featureFlags }] }), read at run time so it
// never has to be copied into the repository.
const fixture: { globals: { key: string; value: unknown }[]; orgs: unknown[] } = process.env
  .FEATURE_FLAG_EXPORT
  ? JSON.parse(readFileSync(process.env.FEATURE_FLAG_EXPORT, "utf8"))
  : syntheticFixture;

// The global FeatureFlag rows come from the fixture, so every resolution here is in memory.
vi.mock("~/db.server", async (importOriginal) => {
  const actual = await importOriginal<typeof DbServerModule>();
  const { readFileSync } = await import("node:fs");
  const data: { globals: { key: string; value: unknown }[] } = process.env.FEATURE_FLAG_EXPORT
    ? JSON.parse(readFileSync(process.env.FEATURE_FLAG_EXPORT, "utf8"))
    : (await import("./fixtures/featureFlagRulesOrgs.json")).default;
  const featureFlag = {
    findMany: async () => data.globals,
    findFirst: async ({ where }: { where: { key: string } }) =>
      data.globals.find((row) => row.key === where.key) ?? null,
  };
  const client = { featureFlag };
  return { ...actual, prisma: client, $replica: client };
});

type Org = { id: string; featureFlags: unknown };
const orgs = fixture.orgs as Org[];
const catalogKeys = Object.keys(FeatureFlagCatalog) as FeatureFlagKey[];

function controllerReturning(
  values: (organizationId: string) => Record<string, unknown>
): FeatureFlagRulesController {
  return {
    ready: async () => {},
    ruleValues: values,
    refreshGroups: async () => {},
    recordChange: async () => {},
    adminPages: () => [],
    adminPage: async () => null,
    organizationAdminPanels: async () => [],
    handleAdminAction: async () => ({ ok: true }),
    stop: async () => {},
  };
}

async function expectUnchanged(org: Org) {
  // Catches: orgFlags copying, normalizing or defaulting the stored value (null to {}, an array or
  // string to an object), which would change what a reader gets with no rule for the org.
  expect(Object.is(orgFlags(org), org.featureFlags)).toBe(true);
  // Catches: flags({ org }) resolving differently from today's flags({ overrides }).
  expect(await flags({ org })).toEqual(
    await flags({ overrides: org.featureFlags as Record<string, unknown> })
  );
  for (const key of catalogKeys) {
    expect(await flag({ key, org })).toEqual(
      await flag({ key, overrides: org.featureFlags as Record<string, unknown> })
    );
  }
}

describe("orgFlags and flag resolution equivalence", () => {
  afterEach(() => setFeatureFlagRulesControllerForTests(null));

  it.each(orgs.map((org) => [org.id, org] as const))(
    "%s resolves as today with no plugin",
    async (_id, org) => {
      setFeatureFlagRulesControllerForTests(null);
      await expectUnchanged(org);
    }
  );

  it.each(orgs.map((org) => [org.id, org] as const))(
    "%s resolves as today with a plugin and no rules",
    async (_id, org) => {
      setFeatureFlagRulesControllerForTests(controllerReturning(() => ({})));
      await expectUnchanged(org);
    }
  );

  // Catches: a plugin that throws taking the read path down instead of returning no rule values.
  it("treats a throwing plugin as no rules", async () => {
    setFeatureFlagRulesControllerForTests(
      controllerReturning(() => {
        throw new Error("boom");
      })
    );
    for (const org of orgs) await expectUnchanged(org);
  });

  it("puts rule values under the org's own overrides", async () => {
    setFeatureFlagRulesControllerForTests(
      controllerReturning((id) =>
        id === "org_fx_valid" || id.startsWith("org_fx_group_member") || id === "org_fx_string"
          ? { [FEATURE_FLAG.hasDocsPanel]: true }
          : {}
      )
    );
    const byId = new Map(orgs.map((org) => [org.id, org]));
    const member = byId.get("org_fx_group_member")!;
    const overridden = byId.get("org_fx_group_member_override")!;

    // Catches: a rule value not reaching flag() for a member with no overrides.
    expect(orgFlags(member)).toEqual({ hasDocsPanel: true });
    expect(await flag({ key: FEATURE_FLAG.hasDocsPanel, org: member })).toBe(true);
    // Catches: a rule beating an org override (the override key wins whatever its value).
    expect(orgFlags(overridden)).toEqual({ hasDocsPanel: false });
    expect(await flag({ key: FEATURE_FLAG.hasDocsPanel, org: overridden })).toBe(false);
    // Catches: a stored non-object being spread into the result (a string spreads its characters).
    expect(orgFlags(byId.get("org_fx_string")!)).toEqual({ hasDocsPanel: true });
    // Catches: a rule value dropping the org's other stored keys.
    expect(orgFlags(byId.get("org_fx_valid")!)).toEqual({
      hasComputeAccess: true,
      hasDocsPanel: true,
    });
    // An org without rule values is untouched.
    await expectUnchanged(byId.get("org_fx_empty")!);
  });
});

// A replayed buffered trigger (or a buffered cancel) passes featureFlags: undefined so the store
// resolvers read the org's current stored overrides instead of the buffered copy.
describe("an org whose flags weren't loaded", () => {
  afterEach(() => setFeatureFlagRulesControllerForTests(null));
  const replayed = { id: "org_replayed", featureFlags: undefined };
  const stored = { snapshotStoreMode: "redis-only", waitpointStoreEnabled: true };
  const unrelatedRule = controllerReturning(() => ({ [FEATURE_FLAG.hasDocsPanel]: true }));

  // Catches: an unrelated matching rule turning "not loaded" into a loaded object, so the store
  // resolvers skip the stored read and route the run by the global value instead of the org's.
  it("stays not loaded when a rule matches the org", () => {
    setFeatureFlagRulesControllerForTests(unrelatedRule);
    expect(orgFlags(replayed)).toBeUndefined();
  });

  it.each([
    ["no", null],
    ["an unrelated", unrelatedRule],
  ] as const)(
    "the snapshot store resolver reads the stored override with %s matching group rule",
    async (_name, controller) => {
      setFeatureFlagRulesControllerForTests(controller);
      let lookups = 0;
      const resolver = createSnapshotRolloutResolver(
        () => ({ snapshotStoreMode: "off" }),
        async () => (lookups++, stored)
      );
      expect(await resolver.resolveDial(replayed.id, orgFlags(replayed))).toBe("redis-only");
      expect(lookups).toBe(1);
    }
  );

  it.each([
    ["no", null],
    ["an unrelated", unrelatedRule],
  ] as const)(
    "the waitpoint store resolver reads the stored override with %s matching group rule",
    async (_name, controller) => {
      setFeatureFlagRulesControllerForTests(controller);
      const resolve = createWaitpointStoreEnabledResolver(
        () => ({ waitpointStoreEnabled: false }),
        async () => stored,
        0
      );
      expect(await resolve(replayed.id, orgFlags(replayed))).toBe(true);
    }
  );
});

describe("rule values a rule may not set", () => {
  afterEach(() => setFeatureFlagRulesControllerForTests(null));

  // Catches: a plugin value for a graced or locked flag reaching readers (store routing reads
  // resolved flags), which would flip a graced flag without its grace window.
  it("drops graced, locked, stored-only and unknown keys from the plugin", () => {
    const graced = GRACED_FLAG_GROUPS[0]!.primary;
    const locked = [...GLOBAL_LOCKED_FLAGS][0]!;
    setFeatureFlagRulesControllerForTests(
      controllerReturning(() => ({
        [graced]: true,
        [locked]: true,
        [FEATURE_FLAG.activeRunStoreEnabled]: true,
        notAFlag: true,
        [FEATURE_FLAG.hasDocsPanel]: true,
      }))
    );
    const empty = orgs.find((org) => org.id === "org_fx_empty")!;
    expect(orgFlags(empty)).toEqual({ hasDocsPanel: true });

    setFeatureFlagRulesControllerForTests(
      controllerReturning(() => ({ [graced]: true, [locked]: true }))
    );
    expect(Object.is(orgFlags(empty), empty.featureFlags)).toBe(true);
  });
});

describe("the organization flags the dashboard loader sends", () => {
  afterEach(() => setFeatureFlagRulesControllerForTests(null));

  // Catches: a rule's reason or group name reaching the browser through the org's flag set
  // (threat model T9), even from a plugin that puts extra keys in its values.
  it("carries flag values only, never a reason or a group name", async () => {
    const controller = controllerReturning((id) =>
      id === "org_fx_group_member"
        ? { [FEATURE_FLAG.hasDocsPanel]: true, group: "secret-group", reason: "secret-reason" }
        : {}
    );
    setFeatureFlagRulesControllerForTests(controller);

    const member = orgs.find((org) => org.id === "org_fx_group_member")!;
    const payload = await resolveOrganizationFeatureFlags(member);

    expect(payload.hasDocsPanel).toBe(true);
    expect(Object.keys(payload).every((key) => key in FeatureFlagCatalog)).toBe(true);
    for (const value of Object.values(payload)) expect(typeof value).not.toBe("object");
    expect(JSON.stringify(payload)).not.toMatch(/secret-(group|reason)/);
  });
});

describe("ruleEligibleFlagKeys", () => {
  // Catches: a graced primary, a grace stamp, an infrastructure flag, a store routing flag or
  // a flag only ever read globally (a rule for it would save and then do nothing) becoming settable
  // by a rule.
  it("leaves out graced groups, locked and stored-only flags", () => {
    const eligible = new Set(ruleEligibleFlagKeys());
    for (const group of GRACED_FLAG_GROUPS) {
      expect(eligible.has(group.primary)).toBe(false);
      for (const key of group.derived) expect(eligible.has(key)).toBe(false);
    }
    for (const key of GLOBAL_LOCKED_FLAGS) expect(eligible.has(key)).toBe(false);
    for (const key of ORG_LOCKED_FLAGS) expect(eligible.has(key)).toBe(false);
    for (const key of STORED_ONLY_FLAGS) expect(eligible.has(key)).toBe(false);
    // Read from the stored column by a service outside the webapp.
    expect(eligible.has(FEATURE_FLAG.deployNowEnabled)).toBe(false);
    expect(eligible.has(FEATURE_FLAG.deploymentIndexCaptureEnabled)).toBe(false);
    // Archive routing: a rule would move an org's runs to the archive without the store rollout.
    expect(eligible.has(FEATURE_FLAG.archiveStoreEnabled)).toBe(false);
    // Server signing: a rule could reach environments whose signing keys aren't backfilled yet.
    expect(eligible.has(FEATURE_FLAG.signWithoutRootKeys)).toBe(false);
    // Compute access: saved default and allowed regions would outlast a paused rule.
    expect(eligible.has(FEATURE_FLAG.hasComputeAccess)).toBe(false);
    expect(eligible.has(FEATURE_FLAG.hasDocsPanel)).toBe(true);
  });
});

describe("validateFlagValue", () => {
  // Catches: a rule value that only passes the catalog schema by coercion being saved or loaded.
  // z.coerce.boolean() reads the text "false" as true, so the org would get the opposite of what
  // the admin typed. The host passes this check to the plugin for both save and snapshot load.
  it("refuses a value the schema would coerce, naming the flag", () => {
    const refused = validateFlagValue(FEATURE_FLAG.hasDocsPanel, "false");
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.message).toContain(FEATURE_FLAG.hasDocsPanel);
    expect(validateFlagValue(FEATURE_FLAG.hasDocsPanel, 0).ok).toBe(false);
    expect(validateFlagValue(FEATURE_FLAG.computeMigrationFreePercentage, "50").ok).toBe(false);
  });

  // Catches: the org panel not knowing what flag() serves for a coercible stored override.
  it("says what a coercible value reads as, and nothing for one that fails outright", () => {
    expect(validateFlagValue(FEATURE_FLAG.hasDocsPanel, "false")).toMatchObject({ reads: true });
    expect(validateFlagValue(FEATURE_FLAG.computeMigrationFreePercentage, 500)).not.toHaveProperty(
      "reads"
    );
  });

  it("accepts a value the schema returns unchanged", () => {
    expect(validateFlagValue(FEATURE_FLAG.hasDocsPanel, false)).toEqual({ ok: true });
    expect(validateFlagValue(FEATURE_FLAG.computeMigrationFreePercentage, 50)).toEqual({
      ok: true,
    });
  });

  // Catches: a value that fails the schema outright being accepted.
  it("refuses a value that fails the schema", () => {
    expect(validateFlagValue(FEATURE_FLAG.computeMigrationFreePercentage, 500).ok).toBe(false);
    expect(validateFlagValue("notAFlag", true).ok).toBe(false);
  });

  // Catches: a key named after an Object.prototype member finding Object's own function in the
  // catalog and throwing on safeParse instead of being refused as unknown.
  it("refuses prototype member names as unknown flags", () => {
    for (const key of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      expect(validateFlagValue(key, true)).toEqual({ ok: false, message: `Unknown flag "${key}"` });
    }
  });
});

describe("the scheduled group refresh", () => {
  // Catches: the common worker's schedule doing work (or throwing) on a deploy with no plugin.
  it("is a no-op without a plugin", async () => {
    expect(await refreshFeatureFlagGroups(async () => null)).toBe(false);
  });

  // Catches: the schedule not reaching the plugin, or swallowing its failure (source down)
  // so the job reports success while the groups go stale.
  it("calls the plugin's refreshGroups and passes its failure on", async () => {
    const refreshGroups = vi.fn(async () => {});
    const controller = { ...controllerReturning(() => ({})), refreshGroups };
    expect(await refreshFeatureFlagGroups(async () => controller)).toBe(true);
    expect(refreshGroups).toHaveBeenCalledTimes(1);

    refreshGroups.mockRejectedValueOnce(new Error("data source unreachable"));
    await expect(refreshFeatureFlagGroups(async () => controller)).rejects.toThrow(
      "data source unreachable"
    );
  });
});

describe("override changes between two stored values", () => {
  // Catches: removing a stored null override (or adding one) writing no history row, because
  // null and "not set" compare equal.
  it("counts a key added or removed with a null value", () => {
    expect(overrideChanges("org_1", { hasDocsPanel: null }, {})).toEqual([
      overrideChange("org_1", "hasDocsPanel", null, undefined),
    ]);
    expect(overrideChanges("org_1", {}, { hasDocsPanel: null })).toHaveLength(1);
    expect(overrideChanges("org_1", { hasDocsPanel: null }, { hasDocsPanel: null })).toEqual([]);
    expect(overrideChanges("org_1", { a: 1, b: true }, { a: 1, b: false })).toEqual([
      overrideChange("org_1", "b", true, false),
    ]);
  });
});

describe("the flag change history", () => {
  afterEach(() => setFeatureFlagRulesControllerForTests(null));

  // Catches: a slow or hung plugin database holding an override save, a global save or a deploy's
  // compute-only sync, which all wait for the history after their own commit.
  it("waits a bounded time for a plugin that never answers", async () => {
    const recordChange = vi.fn(() => new Promise<void>(() => {}));
    setFeatureFlagRulesControllerForTests({ ...controllerReturning(() => ({})), recordChange });
    const startedAt = Date.now();
    await reportFlagChanges([overrideChange("org_1", "hasDocsPanel", null, true)], {}, 50);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(recordChange).toHaveBeenCalledTimes(1);
  });

  // Catches: one failed history row stopping the rest of the changes from being recorded.
  it("records every change when one fails", async () => {
    const recordChange = vi
      .fn<FeatureFlagRulesController["recordChange"]>()
      .mockRejectedValueOnce(new Error("plugin database down"))
      .mockResolvedValue(undefined);
    setFeatureFlagRulesControllerForTests({ ...controllerReturning(() => ({})), recordChange });
    await reportFlagChanges(
      [
        overrideChange("org_1", "hasDocsPanel", null, true),
        overrideChange("org_1", "bufferedTasks", null, true),
      ],
      { userId: "user_admin" }
    );
    expect(recordChange.mock.calls.map(([c]) => [c.flagKey, c.actorUserId])).toEqual([
      ["hasDocsPanel", "user_admin"],
      ["bufferedTasks", "user_admin"],
    ]);
  });
});
