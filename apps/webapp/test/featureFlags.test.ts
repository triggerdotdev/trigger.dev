// flag() resolves a per-org override without paying for the global row: a valid override
// short-circuits the query, an invalid one still falls through to the global value.
// NEVER mocks the DB: real testcontainers Postgres FeatureFlag rows, with the findFirst
// call counted by a delegating wrapper around the real client.
import { PrismaClient } from "@trigger.dev/database";
import { postgresTest } from "@internal/testcontainers";
import net from "node:net";
import { setTimeout } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as DbServerModule from "~/db.server";
import type { PrismaClientOrTransaction } from "~/db.server";
import { logger } from "~/services/logger.server";
import { createReloadingRegistry } from "~/utils/reloadingRegistry.server";
import {
  FEATURE_FLAG,
  FeatureFlagCatalog,
  getAllFlagControlTypes,
  hasUnreadableTurnEvalsOverride,
  mergeReplacedOrgFlags,
  GLOBAL_LOCKED_FLAGS,
  GRACED_FLAG_GROUPS,
  ORG_LOCKED_FLAG_EFFECT,
  ORG_LOCKED_FLAGS,
  parseStoredOrgFlags,
  validatePartialFeatureFlags,
} from "~/v3/featureFlags";
import { flags, makeFlag, makeSetFlag } from "~/v3/featureFlags.server";
import { createArchiveStoreEnabledResolver } from "~/v3/utils/archiveStoreEnabled.server";
import { createOutflowDecision } from "~/v3/utils/outflowEnabled.server";
import {
  createRunResidencyAllowedResolver,
  createRunResidencyEnabledResolver,
  createRunResidencyHasBeenOnResolver,
  readFlagByName,
} from "~/v3/utils/runResidency.server";
import { createRunResidencyGate } from "~/v3/utils/runResidencyGate.server";
import { splitRunStoreDeps } from "~/v3/runStore.server";
import {
  MEMORYDB_SHARD_KEY,
  organizationContext,
  RoutingRunStore,
  type OrganizationContext,
  type RunStore,
} from "@internal/run-store";

vi.setConfig({ testTimeout: 60_000 });

const db = vi.hoisted(() => ({ client: null as unknown as PrismaClient }));

// `flags` is built on the app's default client: forward it to the current test's database.
vi.mock("~/db.server", async (importOriginal) => {
  const actual = await importOriginal<typeof DbServerModule>();
  const client = new Proxy(
    {},
    {
      get(_target, prop) {
        const value = (db.client as any)[prop];
        return typeof value === "function" ? value.bind(db.client) : value;
      },
    }
  );
  // The control-plane resolver reads the replica when split mode is on: forward it too.
  return { ...actual, prisma: client, $replica: client };
});

const KEY = FEATURE_FLAG.dashboardAgentTurnEvalsEnabled;

function countingClient(prisma: PrismaClient) {
  const calls = { findFirst: 0 };
  const client = {
    featureFlag: {
      findFirst: (args: unknown) => {
        calls.findFirst++;
        return (prisma.featureFlag.findFirst as (a: unknown) => unknown)(args);
      },
    },
  } as unknown as PrismaClientOrTransaction;

  return { client, calls };
}

describe("flag() override resolution", () => {
  postgresTest(
    "a valid `false` override wins without querying the global row",
    async ({ prisma }) => {
      await makeSetFlag(prisma)({ key: KEY, value: true });
      const { client, calls } = countingClient(prisma);

      const result = await makeFlag(client)({
        key: KEY,
        defaultValue: true,
        overrides: { [KEY]: false },
      });

      expect(result).toBe(false);
      expect(calls.findFirst).toBe(0);
    }
  );

  postgresTest(
    "a valid `true` override wins without querying the global row",
    async ({ prisma }) => {
      await makeSetFlag(prisma)({ key: KEY, value: false });
      const { client, calls } = countingClient(prisma);

      const result = await makeFlag(client)({
        key: KEY,
        defaultValue: false,
        overrides: { [KEY]: true },
      });

      expect(result).toBe(true);
      expect(calls.findFirst).toBe(0);
    }
  );

  postgresTest(
    "an override that fails the schema falls through to the global value",
    async ({ prisma }) => {
      await makeSetFlag(prisma)({ key: KEY, value: true });
      const { client, calls } = countingClient(prisma);

      const result = await makeFlag(client)({
        key: KEY,
        defaultValue: false,
        overrides: { [KEY]: "yes please" },
      });

      expect(result).toBe(true);
      expect(calls.findFirst).toBe(1);
    }
  );

  postgresTest("no override still queries the global row", async ({ prisma }) => {
    await makeSetFlag(prisma)({ key: KEY, value: true });
    const { client, calls } = countingClient(prisma);

    const result = await makeFlag(client)({
      key: KEY,
      defaultValue: false,
      overrides: {},
    });

    expect(result).toBe(true);
    expect(calls.findFirst).toBe(1);
  });
});

describe("flags()", () => {
  // Catches: flags() returning a stored key outside the catalogue, or a value its schema rejects.
  postgresTest("returns only catalogue keys whose stored value parses", async ({ prisma }) => {
    db.client = prisma;
    await prisma.featureFlag.createMany({
      data: [
        { key: FEATURE_FLAG.waitpointStoreEnabled, value: true },
        { key: "notInTheCatalogue", value: true },
        { key: FEATURE_FLAG.snapshotStoreMode, value: "not-a-mode" },
      ],
    });

    expect(await flags()).toEqual({ [FEATURE_FLAG.waitpointStoreEnabled]: true });
  });
});

// The fall-through above is right for an entitlement and wrong for consent: judging sends the
// turn to a third-party model, so the eval flag refuses on an override it cannot read.
describe("hasUnreadableTurnEvalsOverride", () => {
  it("is false when the org has no opinion", () => {
    expect(hasUnreadableTurnEvalsOverride({})).toBe(false);
    expect(hasUnreadableTurnEvalsOverride(null)).toBe(false);
    expect(hasUnreadableTurnEvalsOverride([])).toBe(false);
    expect(hasUnreadableTurnEvalsOverride({ somethingElse: "nonsense" })).toBe(false);
  });

  it("is false for a real boolean, either way", () => {
    expect(hasUnreadableTurnEvalsOverride({ [KEY]: false })).toBe(false);
    expect(hasUnreadableTurnEvalsOverride({ [KEY]: true })).toBe(false);
  });

  // The dangerous one: `flag()` would drop "false" and hand back the global default, which is on.
  it("is true for a stringified boolean or any other garbage", () => {
    expect(hasUnreadableTurnEvalsOverride({ [KEY]: "false" })).toBe(true);
    expect(hasUnreadableTurnEvalsOverride({ [KEY]: "true" })).toBe(true);
    expect(hasUnreadableTurnEvalsOverride({ [KEY]: 0 })).toBe(true);
    expect(hasUnreadableTurnEvalsOverride({ [KEY]: null })).toBe(true);
  });
});

describe("deployNowEnabled flag", () => {
  it("is registered as a strict boolean flag", () => {
    expect(FEATURE_FLAG.deployNowEnabled).toBe("deployNowEnabled");
    const schema = FeatureFlagCatalog[FEATURE_FLAG.deployNowEnabled];
    expect(schema.safeParse(true).success).toBe(true);
    // strict boolean: the string "false" must NOT coerce to a boolean
    expect(schema.safeParse("false").success).toBe(false);
  });
});

describe("triggerContextDepthCheck flag", () => {
  // Catches: the mode missing from the global flags page, editable per org (nothing reads an org
  // value), or a value other than the three modes being saved.
  it("is a global enum the flags page can set", () => {
    expect(FEATURE_FLAG.triggerContextDepthCheck).toBe("triggerContextDepthCheck");
    expect(getAllFlagControlTypes().triggerContextDepthCheck).toEqual({
      type: "enum",
      options: ["off", "log", "enforce"],
    });
    expect(GLOBAL_LOCKED_FLAGS).not.toContain(FEATURE_FLAG.triggerContextDepthCheck);
    expect(ORG_LOCKED_FLAGS).toContain(FEATURE_FLAG.triggerContextDepthCheck);
    expect(ORG_LOCKED_FLAG_EFFECT[FEATURE_FLAG.triggerContextDepthCheck]).toBe("ignored");

    for (const mode of ["off", "log", "enforce"]) {
      expect(validatePartialFeatureFlags({ triggerContextDepthCheck: mode }).success).toBe(true);
    }
    for (const value of ["ENFORCE", "", "on", true, null]) {
      expect(validatePartialFeatureFlags({ triggerContextDepthCheck: value }).success).toBe(false);
    }
  });
});

describe("clickhouseFeedEnabled flag", () => {
  // Catches: the key missing from the catalogue, or a coercing schema that reads "false" as on.
  it("is in the catalogue as a strict boolean, editable as a boolean", () => {
    expect(FEATURE_FLAG.clickhouseFeedEnabled).toBe("clickhouseFeedEnabled");
    const schema = FeatureFlagCatalog[FEATURE_FLAG.clickhouseFeedEnabled];
    expect(schema.safeParse(true)).toEqual({ success: true, data: true });
    expect(schema.safeParse(false)).toEqual({ success: true, data: false });
    for (const value of ["true", "false", 1, 0, null]) {
      expect(schema.safeParse(value).success).toBe(false);
    }

    const partial = validatePartialFeatureFlags({ clickhouseFeedEnabled: true });
    expect(partial.success).toBe(true);
    expect(partial.data).toEqual({ clickhouseFeedEnabled: true });

    expect(getAllFlagControlTypes().clickhouseFeedEnabled).toEqual({ type: "boolean" });
  });

  // Catches: an org override stored as an unknown key, or a string "true" accepted as on.
  it("keeps an org override only as a real boolean", () => {
    expect(parseStoredOrgFlags({ clickhouseFeedEnabled: false })).toEqual({
      valid: { clickhouseFeedEnabled: false },
      invalid: {},
      unknownKeys: {},
    });
    expect(parseStoredOrgFlags({ clickhouseFeedEnabled: "true" })).toEqual({
      valid: {},
      invalid: { clickhouseFeedEnabled: "true" },
      unknownKeys: {},
    });

    expect(mergeReplacedOrgFlags({ clickhouseFeedEnabled: true }, {})).toEqual({
      success: true,
      flags: { clickhouseFeedEnabled: true },
    });
    expect(mergeReplacedOrgFlags({ clickhouseFeedEnabled: "true" }, {})).toEqual({
      success: false,
      rejectedKeys: ["clickhouseFeedEnabled"],
    });
  });
});

describe("activeRunStoreEnabled flag", () => {
  // Catches: the key missing from the catalogue, a coercing schema that reads "false" as on, or a
  // lock that keeps operators from setting it.
  it("is in the catalogue as a strict boolean, editable as a boolean", () => {
    expect(FEATURE_FLAG.activeRunStoreEnabled).toBe("activeRunStoreEnabled");
    const schema = FeatureFlagCatalog[FEATURE_FLAG.activeRunStoreEnabled];
    expect(schema.safeParse(true)).toEqual({ success: true, data: true });
    expect(schema.safeParse(false)).toEqual({ success: true, data: false });
    for (const value of ["true", "false", 1, 0, null]) {
      expect(schema.safeParse(value).success).toBe(false);
    }
    const partial = validatePartialFeatureFlags({ activeRunStoreEnabled: true });
    expect(partial.success).toBe(true);
    expect(partial.data).toEqual({ activeRunStoreEnabled: true });
    expect(getAllFlagControlTypes().activeRunStoreEnabled).toEqual({ type: "boolean" });
    expect(GLOBAL_LOCKED_FLAGS).not.toContain(FEATURE_FLAG.activeRunStoreEnabled);
    expect(ORG_LOCKED_FLAGS).not.toContain(FEATURE_FLAG.activeRunStoreEnabled);
  });

  // Catches: an org override stored as an unknown key, or a string "true" accepted as on.
  it("keeps an org override only as a real boolean", () => {
    expect(parseStoredOrgFlags({ activeRunStoreEnabled: false })).toEqual({
      valid: { activeRunStoreEnabled: false },
      invalid: {},
      unknownKeys: {},
    });
    expect(parseStoredOrgFlags({ activeRunStoreEnabled: "true" })).toEqual({
      valid: {},
      invalid: { activeRunStoreEnabled: "true" },
      unknownKeys: {},
    });
    expect(mergeReplacedOrgFlags({ activeRunStoreEnabled: true }, {})).toEqual({
      success: true,
      flags: { activeRunStoreEnabled: true },
    });
    expect(mergeReplacedOrgFlags({ activeRunStoreEnabled: "true" }, {})).toEqual({
      success: false,
      rejectedKeys: ["activeRunStoreEnabled"],
    });
  });

  // Catches: a read that skips the override, the global value or the off default, or that takes a
  // string override as on.
  it("reads the override, then the global value, then off", () => {
    const read = (flags: unknown, globals?: Record<string, unknown>) =>
      readFlagByName(FEATURE_FLAG.activeRunStoreEnabled, flags, () => globals);
    expect(read({})).toBe(false);
    expect(read({ activeRunStoreEnabled: true })).toBe(true);
    expect(read({}, { activeRunStoreEnabled: true })).toBe(true);
    expect(read({ activeRunStoreEnabled: false }, { activeRunStoreEnabled: true })).toBe(false);
    expect(read({ activeRunStoreEnabled: "true" })).toBe(false);
    expect(read({ activeRunStoreEnabled: "false" }, { activeRunStoreEnabled: true })).toBe(true);
  });
});

describe("runResidencyEnabled flag", () => {
  // Catches: a coercing schema, which reads the string "false" as on and enrols the wrong orgs.
  it("is registered as a strict boolean flag", () => {
    expect(FEATURE_FLAG.runResidencyEnabled).toBe("runResidencyEnabled");
    const schema = FeatureFlagCatalog[FEATURE_FLAG.runResidencyEnabled];
    expect(schema.safeParse(true).success).toBe(true);
    expect(schema.safeParse(false).success).toBe(true);
    for (const value of ["true", "false", 1, null]) {
      expect(schema.safeParse(value).success).toBe(false);
    }
    const partial = validatePartialFeatureFlags({ runResidencyEnabled: true });
    expect(partial.success && partial.data).toEqual({ runResidencyEnabled: true });
  });

  // Catches: a coercing stamp schema, an editable stamp, or the switch missing from the grace table.
  it("registers the switch's grace stamps as locked, derived keys of a keep-on group", () => {
    const prev = FeatureFlagCatalog[FEATURE_FLAG.runResidencyEnabledPrev];
    expect(prev.safeParse(true).success).toBe(true);
    expect(prev.safeParse(false).success).toBe(true);
    for (const value of ["true", 1, null]) {
      expect(prev.safeParse(value).success).toBe(false);
    }
    const flippedAt = FeatureFlagCatalog[FEATURE_FLAG.runResidencyEnabledFlippedAt];
    expect(flippedAt.safeParse("2026-01-01T00:00:00.000Z").success).toBe(true);
    expect(flippedAt.safeParse("yesterday").success).toBe(false);

    for (const key of [
      FEATURE_FLAG.runResidencyEnabledPrev,
      FEATURE_FLAG.runResidencyEnabledFlippedAt,
    ]) {
      expect(GLOBAL_LOCKED_FLAGS).toContain(key);
      expect(ORG_LOCKED_FLAGS).toContain(key);
      expect(ORG_LOCKED_FLAG_EFFECT[key]).toBe("derived");
    }
    expect(GRACED_FLAG_GROUPS.find((g) => g.primary === FEATURE_FLAG.runResidencyEnabled)).toEqual({
      primary: FEATURE_FLAG.runResidencyEnabled,
      derived: [FEATURE_FLAG.runResidencyEnabledPrev, FEATURE_FLAG.runResidencyEnabledFlippedAt],
      booleanRule: "keepOn",
    });
  });
});

const HOUR_MS = 60 * 60 * 1000;

type RuleDeps = Parameters<typeof createRunResidencyAllowedResolver>[0];

const ENROLLED_ENV: RuleDeps["env"] = {
  RUN_ENGINE_SNAPSHOT_STORE_REDIS_URL: "redis://127.0.0.1:7101",
  RUN_ENGINE_WAITPOINT_STORE_REDIS_URL: "redis://127.0.0.1:7101",
  TRIGGER_MOLLIFIER_ENABLED: "1",
};

const ENROLLED_FLAGS: Record<string, unknown> = {
  runResidencyEnabled: true,
  waitpointStoreEnabled: true,
  activeRunStoreEnabled: true,
  checkpointStoreEnabled: true,
  clickhouseFeedEnabled: true,
  mollifierEnabled: false,
};

/** The enrolled flags with some keys changed; a key set to `undefined` is removed. */
function enrolledFlags(changes: Record<string, unknown> = {}) {
  const flags = { ...ENROLLED_FLAGS, ...changes };
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined) delete flags[key];
  }
  return flags;
}

/** The rule over the enrolled dependencies with some changed, counting each reader's calls. */
function enrolledRule({
  env = {},
  isSplitEnabled = async () => true,
  readGlobalFlags = () => ({}),
  graceMs = HOUR_MS,
  storeFlagsGraceMs = HOUR_MS,
}: {
  env?: Partial<RuleDeps["env"]>;
  isSplitEnabled?: RuleDeps["isSplitEnabled"];
  readGlobalFlags?: RuleDeps["readGlobalFlags"];
  graceMs?: number;
  storeFlagsGraceMs?: number;
} = {}) {
  const calls = { readGlobalFlags: 0, isSplitEnabled: 0 };
  const rule = createRunResidencyAllowedResolver({
    env: { ...ENROLLED_ENV, ...env },
    isSplitEnabled: () => {
      calls.isSplitEnabled++;
      return isSplitEnabled();
    },
    readGlobalFlags: () => {
      calls.readGlobalFlags++;
      return readGlobalFlags();
    },
    graceMs,
    storeFlagsGraceMs,
  });
  return { rule, calls };
}

function globals(values: Record<string, unknown>) {
  return () => values as Partial<FeatureFlagCatalog>;
}

describe("createRunResidencyEnabledResolver", () => {
  // Catches: the switch reading global before override, coercing a string, or treating null as no flags.
  it.each([
    ["override true, global false", { runResidencyEnabled: true }, false, true],
    ["override false, global true", { runResidencyEnabled: false }, true, false],
    ["no override, global true", {}, true, true],
    ["no override, global false", {}, false, false],
    ["no override, global undefined", {}, undefined, false],
    ['override "true", global false', { runResidencyEnabled: "true" }, false, false],
    ['override "true", global true', { runResidencyEnabled: "true" }, true, true],
    ["flags in hand null, global true", null, true, true],
  ])("%s", (_name, organizationFlags, global, expected) => {
    const enabled = createRunResidencyEnabledResolver(
      () => (global === undefined ? undefined : { runResidencyEnabled: global }),
      HOUR_MS
    );
    expect(enabled(organizationFlags)).toBe(expected);
  });

  // Catches: the switch not reading the in-memory global flags the registry loads.
  it("reads the global value from a reloading registry once it has loaded", async () => {
    const registry = createReloadingRegistry<Partial<FeatureFlagCatalog>>({
      name: "test-run-residency",
      intervalMs: 10_000,
      autoStart: false,
      load: async () => ({ runResidencyEnabled: true }),
    });
    try {
      const enabled = createRunResidencyEnabledResolver(() => registry.current(), HOUR_MS);
      expect(enabled({})).toBe(false);
      await registry.reload();
      expect(enabled({})).toBe(true);
    } finally {
      registry.stop();
    }
  });

  // Catches: falling through to the global value when the caller has no flags in hand.
  it("is off with no flags in hand, without reading the global flags", () => {
    let reads = 0;
    const enabled = createRunResidencyEnabledResolver(() => {
      reads++;
      return { runResidencyEnabled: true };
    }, HOUR_MS);
    expect(enabled(undefined)).toBe(false);
    expect(reads).toBe(0);
  });

  // Catches: the switch swallowing a failed read, which only the rule may turn into "not allowed".
  it("lets a throwing global-flags reader throw", () => {
    const enabled = createRunResidencyEnabledResolver(() => {
      throw new Error("registry broken");
    }, HOUR_MS);
    expect(() => enabled({})).toThrow("registry broken");
  });

  // Catches: the switch read without its grace, or the global flags read more than once per call.
  it("serves an organisation stamp inside the grace of a change from on to off as on", () => {
    let reads = 0;
    const enabled = createRunResidencyEnabledResolver(() => {
      reads++;
      return {};
    }, HOUR_MS);
    const offFromOn = (flippedAtMs: number) => ({
      runResidencyEnabled: false,
      runResidencyEnabledPrev: true,
      runResidencyEnabledFlippedAt: new Date(flippedAtMs).toISOString(),
    });
    expect(enabled(offFromOn(Date.now()))).toBe(true);
    expect(enabled(offFromOn(Date.now() - 2 * HOUR_MS))).toBe(false);
    expect(reads).toBe(2);
  });
});

describe("createRunResidencyHasBeenOnResolver", () => {
  // Catches: the reader not passing the organisation's stamp through, or reading globals once per key.
  it("is true for an organisation stamp recording on with the switch off, reading once per call", () => {
    let reads = 0;
    const hasBeenOn = createRunResidencyHasBeenOnResolver(() => {
      reads++;
      return {};
    });
    expect(
      hasBeenOn({
        runResidencyEnabled: false,
        runResidencyEnabledPrev: true,
        runResidencyEnabledFlippedAt: "2026-01-01T00:00:00.000Z",
      })
    ).toBe(true);
    expect(hasBeenOn({})).toBe(false);
    expect(reads).toBe(2);
  });

  // Catches: the reader falling through to the global flags with no flags in hand.
  it("is false with no flags in hand, without reading the global flags", () => {
    let reads = 0;
    const hasBeenOn = createRunResidencyHasBeenOnResolver(() => {
      reads++;
      return { runResidencyEnabled: true };
    });
    expect(hasBeenOn(undefined)).toBe(false);
    expect(reads).toBe(0);
  });

  // Catches: the reader swallowing a failed read, which the gate's throw boundary owns.
  it("lets a throwing global-flags reader throw", () => {
    const hasBeenOn = createRunResidencyHasBeenOnResolver(() => {
      throw new Error("registry broken");
    });
    expect(() => hasBeenOn({})).toThrow("registry broken");
  });
});

describe("createRunResidencyAllowedResolver", () => {
  // Catches: the rule failing an enrolled org, or reading a flag outside the rule.
  it("allows the enrolled inputs, whatever the flags outside the rule say", async () => {
    expect(await enrolledRule().rule(enrolledFlags())).toBe(true);
    const outside = {
      archiveStoreEnabled: false,
      outflowEnabled: false,
      idempotencyStoreEnabled: false,
      archiveReadPathEnabled: false,
      batchStoreEnabled: false,
    };
    expect(await enrolledRule().rule(enrolledFlags(outside))).toBe(true);
  });

  // Catches: a condition dropped from the rule, or one read the wrong way.
  it.each<[string, Parameters<typeof enrolledRule>[0], Record<string, unknown>]>([
    ["runResidencyEnabled: false", {}, { runResidencyEnabled: false }],
    ["isSplitEnabled resolving false", { isSplitEnabled: async () => false }, {}],
    [
      "snapshot store URL undefined",
      { env: { RUN_ENGINE_SNAPSHOT_STORE_REDIS_URL: undefined } },
      {},
    ],
    ['snapshot store URL ""', { env: { RUN_ENGINE_SNAPSHOT_STORE_REDIS_URL: "" } }, {}],
    [
      "waitpoint store URL undefined",
      { env: { RUN_ENGINE_WAITPOINT_STORE_REDIS_URL: undefined } },
      {},
    ],
    ['waitpoint store URL ""', { env: { RUN_ENGINE_WAITPOINT_STORE_REDIS_URL: "" } }, {}],
    ["waitpointStoreEnabled: false", {}, { waitpointStoreEnabled: false }],
    ["waitpointStoreEnabled removed", {}, { waitpointStoreEnabled: undefined }],
    ["activeRunStoreEnabled removed", {}, { activeRunStoreEnabled: undefined }],
    ["checkpointStoreEnabled removed", {}, { checkpointStoreEnabled: undefined }],
    ["clickhouseFeedEnabled removed", {}, { clickhouseFeedEnabled: undefined }],
    ["mollifierEnabled: true", {}, { mollifierEnabled: true }],
  ])("refuses with %s", async (_name, deps, flags) => {
    expect(await enrolledRule(deps).rule(enrolledFlags(flags))).toBe(false);
  });

  // Catches: the mollifier condition reading the global value or ignoring the process switch.
  it.each<[string, Parameters<typeof enrolledRule>[0], Record<string, unknown>, boolean]>([
    [
      'override true, TRIGGER_MOLLIFIER_ENABLED "0"',
      { env: { TRIGGER_MOLLIFIER_ENABLED: "0" } },
      { mollifierEnabled: true },
      true,
    ],
    [
      "no override, global true",
      { readGlobalFlags: globals({ mollifierEnabled: true }) },
      { mollifierEnabled: undefined },
      true,
    ],
    ['override true, TRIGGER_MOLLIFIER_ENABLED "1"', {}, { mollifierEnabled: true }, false],
    ['override "true", which the gate coerces to on', {}, { mollifierEnabled: "true" }, false],
    [
      'override true, TRIGGER_MOLLIFIER_ENABLED "true", which the gate reads as off',
      { env: { TRIGGER_MOLLIFIER_ENABLED: "true" } },
      { mollifierEnabled: true },
      true,
    ],
  ])("mollifier: %s", async (_name, deps, flags, expected) => {
    expect(await enrolledRule(deps).rule(enrolledFlags(flags))).toBe(expected);
  });

  // Catches: the switch or the waitpoint flag read from the organisation alone, ignoring the global value.
  it.each(["runResidencyEnabled", "waitpointStoreEnabled"])(
    "reads %s's global value when the org has no override",
    async (key) => {
      const globalOn = { readGlobalFlags: globals({ [key]: true }) };
      expect(await enrolledRule(globalOn).rule(enrolledFlags({ [key]: undefined }))).toBe(true);
      expect(await enrolledRule(globalOn).rule(enrolledFlags({ [key]: false }))).toBe(false);
    }
  );

  // Catches: the rule passing no grace to the switch, so a change from on to off cuts over at once.
  it("holds the switch condition inside the grace of a change from on to off", async () => {
    const offFromOn = enrolledFlags({
      runResidencyEnabled: false,
      runResidencyEnabledPrev: true,
      runResidencyEnabledFlippedAt: new Date().toISOString(),
    });
    expect(await enrolledRule({ graceMs: HOUR_MS }).rule(offFromOn)).toBe(true);
  });

  // Catches: the store flags read through the switch's grace instead of their own.
  it("reads the store flags through their own grace", async () => {
    const enabledAgo = (ms: number) =>
      enrolledFlags({
        waitpointStoreEnabledPrev: false,
        waitpointStoreEnabledFlippedAt: new Date(Date.now() - ms).toISOString(),
      });
    const rule = enrolledRule({ graceMs: HOUR_MS, storeFlagsGraceMs: 15_000 }).rule;
    expect(await rule(enabledAgo(5_000))).toBe(false);
    expect(await rule(enabledAgo(20_000))).toBe(true);
  });

  // Catches: null flags treated as "no flags in hand" by the rule, which then ignores the global values.
  it("treats null flags as flags in hand and reads the global values", async () => {
    const { rule } = enrolledRule({ readGlobalFlags: globals(ENROLLED_FLAGS) });
    expect(await rule(null)).toBe(true);
  });

  // Catches: other projects' flags coerced from a string, or read global before override.
  it.each(["activeRunStoreEnabled", "checkpointStoreEnabled", "clickhouseFeedEnabled"])(
    "reads %s by name",
    async (key) => {
      expect(await enrolledRule().rule(enrolledFlags({ [key]: "true" }))).toBe(false);
      const globalOn = { readGlobalFlags: globals({ [key]: true }) };
      expect(await enrolledRule(globalOn).rule(enrolledFlags({ [key]: false }))).toBe(false);
      expect(await enrolledRule(globalOn).rule(enrolledFlags({ [key]: undefined }))).toBe(true);
    }
  );

  // Catches: a read with no flags in hand, a global read per condition, or a split probe for an org whose switch is off.
  it("reads only what it needs", async () => {
    const none = enrolledRule({ readGlobalFlags: globals({ runResidencyEnabled: true }) });
    expect(await none.rule(undefined)).toBe(false);
    expect(none.calls).toEqual({ readGlobalFlags: 0, isSplitEnabled: 0 });

    const enrolled = enrolledRule();
    expect(await enrolled.rule(enrolledFlags())).toBe(true);
    expect(enrolled.calls.readGlobalFlags).toBe(1);

    const switchOff = enrolledRule();
    expect(await switchOff.rule(enrolledFlags({ runResidencyEnabled: false }))).toBe(false);
    expect(switchOff.calls.isSplitEnabled).toBe(0);

    // Split mode off: refused before either store URL is read.
    const urlReads: string[] = [];
    const env = { ...ENROLLED_ENV };
    for (const key of [
      "RUN_ENGINE_SNAPSHOT_STORE_REDIS_URL",
      "RUN_ENGINE_WAITPOINT_STORE_REDIS_URL",
    ] as const) {
      Object.defineProperty(env, key, {
        get: () => (urlReads.push(key), ENROLLED_ENV[key]),
      });
    }
    const splitOff = createRunResidencyAllowedResolver({
      env,
      isSplitEnabled: async () => false,
      readGlobalFlags: () => ({}),
      graceMs: HOUR_MS,
      storeFlagsGraceMs: HOUR_MS,
    });
    expect(await splitOff(enrolledFlags())).toBe(false);
    expect(urlReads).toEqual([]);
  });

  // Catches: the rule warning on a path that did not throw.
  it("logs nothing when allowing or refusing without a throw", async () => {
    const warn = vi.spyOn(logger, "warn");
    try {
      expect(await enrolledRule().rule(enrolledFlags())).toBe(true);
      expect(await enrolledRule().rule(enrolledFlags({ clickhouseFeedEnabled: false }))).toBe(
        false
      );
      expect(await enrolledRule().rule(undefined)).toBe(false);
      expect(warn).toHaveBeenCalledTimes(0);
    } finally {
      warn.mockRestore();
    }
  });

  // Catches: a failure while resolving rejecting the mint, or passing without its one warning.
  it.each<[string, Parameters<typeof enrolledRule>[0], () => unknown, string]>([
    [
      "a global-flags reader that throws",
      {
        readGlobalFlags: () => {
          throw new Error("registry broken");
        },
      },
      () => enrolledFlags(),
      "registry broken",
    ],
    [
      "an isSplitEnabled that rejects",
      { isSplitEnabled: () => Promise.reject(new Error("probe failed")) },
      () => enrolledFlags(),
      "probe failed",
    ],
    [
      "a runResidencyEnabled getter that throws",
      {},
      () =>
        Object.defineProperty(
          enrolledFlags({ runResidencyEnabled: undefined }),
          "runResidencyEnabled",
          {
            enumerable: true,
            get() {
              throw new Error("getter broken");
            },
          }
        ),
      "getter broken",
    ],
  ])("resolves false for %s", async (_name, deps, flags, message) => {
    const warn = vi.spyOn(logger, "warn");
    try {
      await expect(enrolledRule(deps).rule(flags())).resolves.toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith("runResidency.rule_failed", { error: message });
    } finally {
      warn.mockRestore();
    }
  });
});

describe("createRunResidencyGate", () => {
  const STAMP_AT = "2026-01-01T00:00:00.000Z";
  const organizations: Array<[string, unknown, boolean]> = [
    ["plain", null, false],
    ["never-on", { activeRunStoreEnabled: true }, false],
    ["on-record-off", { runResidencyEnabled: true, activeRunStoreEnabled: false }, false],
    ["on", { runResidencyEnabled: true, activeRunStoreEnabled: true }, true],
    [
      "was-on",
      {
        runResidencyEnabled: false,
        runResidencyEnabledPrev: true,
        runResidencyEnabledFlippedAt: STAMP_AT,
        activeRunStoreEnabled: true,
      },
      true,
    ],
  ];

  function countingGate(options: {
    global?: Record<string, unknown>;
    readGlobalFlags?: () => Partial<FeatureFlagCatalog> | undefined;
    resolve?: (
      environmentId: string
    ) => Promise<{ organization: { featureFlags: unknown } } | null>;
  }) {
    const lookups: string[] = [];
    const gate = createRunResidencyGate({
      readGlobalFlags: options.readGlobalFlags ?? globals(options.global ?? {}),
      resolveAuthenticatedEnv: (environmentId) => {
        lookups.push(environmentId);
        return options.resolve?.(environmentId) ?? Promise.resolve(null);
      },
    });
    return { gate, lookups };
  }

  const inScope = <T>(ctx: OrganizationContext | undefined, fn: () => T): T =>
    ctx === undefined ? fn() : organizationContext.run(ctx, fn);

  // Catches: the gate reading the switch's current value instead of "has been on", or opening
  // without the run record flag.
  it.each(organizations)("%s, flags in hand", async (_name, featureFlags, expected) => {
    const { gate, lookups } = countingGate({});
    const ctx = { organizationId: "org_1", environmentId: "env_1", featureFlags };
    await expect(inScope(ctx, () => gate.organizationOpens())).resolves.toBe(expected);
    expect(lookups).toEqual([]);
  });

  // Catches: a look-up whose flags are read differently from the flags in hand.
  it.each(organizations)("%s, through the look-up", async (_name, featureFlags, expected) => {
    const { gate, lookups } = countingGate({
      resolve: async () => ({ organization: { featureFlags } }),
    });
    const ctx = { environmentId: "env_1" };
    await expect(inScope(ctx, () => gate.organizationOpens())).resolves.toBe(expected);
    expect(lookups).toEqual(["env_1"]);
  });

  // Catches: the global value or the global stamp of the switch being ignored.
  it.each<[string, Record<string, unknown>, unknown, boolean]>([
    ["global switch on", { runResidencyEnabled: true }, { activeRunStoreEnabled: true }, true],
    [
      "global stamp on",
      { runResidencyEnabledPrev: true, runResidencyEnabledFlippedAt: STAMP_AT },
      { activeRunStoreEnabled: true },
      true,
    ],
    [
      "global stamp on, organisation override off",
      { runResidencyEnabledPrev: true, runResidencyEnabledFlippedAt: STAMP_AT },
      { runResidencyEnabled: false, activeRunStoreEnabled: true },
      false,
    ],
  ])("%s", async (_name, global, featureFlags, expected) => {
    const { gate } = countingGate({ global });
    const ctx = { organizationId: "org_1", environmentId: "env_1", featureFlags };
    await expect(inScope(ctx, () => gate.organizationOpens())).resolves.toBe(expected);
  });

  // Catches: a gate that opens, or looks up, for a call with no environment in its context.
  it.each<[string, OrganizationContext | undefined]>([
    ["no scope", undefined],
    ["an empty scope", {}],
    [
      "a scope with flags but no environment",
      {
        organizationId: "org_1",
        featureFlags: { runResidencyEnabled: true, activeRunStoreEnabled: true },
      },
    ],
  ])("is closed with %s", async (_name, ctx) => {
    const { gate, lookups } = countingGate({
      global: { runResidencyEnabled: true, activeRunStoreEnabled: true },
      resolve: async () => ({ organization: { featureFlags: null } }),
    });
    await expect(inScope(ctx, () => gate.organizationOpens())).resolves.toBe(false);
    expect(lookups).toEqual([]);
  });

  // Catches: a missing environment read as an organisation with no overrides.
  it("is closed for an environment the resolver does not find", async () => {
    const { gate, lookups } = countingGate({
      global: { runResidencyEnabled: true, activeRunStoreEnabled: true },
    });
    await expect(
      inScope({ environmentId: "env_gone" }, () => gate.organizationOpens())
    ).resolves.toBe(false);
    expect(lookups).toEqual(["env_gone"]);
  });

  // Catches: bornHere() reading anything but the scope's mark.
  it("bornHere() answers the scope's mark alone, with no look-up", () => {
    const { gate, lookups } = countingGate({});
    expect(
      inScope({ environmentId: "env_1", featureFlags: null, bornHere: true }, () => gate.bornHere())
    ).toBe(true);
    expect(inScope({ bornHere: true }, () => gate.bornHere())).toBe(true);
    expect(gate.bornHere()).toBe(false);
    expect(inScope({ environmentId: "env_1" }, () => gate.bornHere())).toBe(false);
    expect(lookups).toEqual([]);
  });

  // Catches: a look-up per operation instead of per scope, or a cache kept across scopes.
  it("looks up once per scope, and again in a new scope", async () => {
    const on = { runResidencyEnabled: true, activeRunStoreEnabled: true };
    const { gate, lookups } = countingGate({
      resolve: async () => ({ organization: { featureFlags: on } }),
    });
    const ask = () =>
      Promise.all([gate.organizationOpens(), gate.organizationOpens(), gate.organizationOpens()]);
    await expect(inScope({ environmentId: "env_1" }, ask)).resolves.toEqual([true, true, true]);
    expect(lookups).toEqual(["env_1"]);
    await expect(inScope({ environmentId: "env_1" }, ask)).resolves.toEqual([true, true, true]);
    expect(lookups).toEqual(["env_1", "env_1"]);
  });

  // Catches: null flags read as no flags in hand, which would add a look-up to every request.
  it("does not look up when the flags in hand are null", async () => {
    const { gate, lookups } = countingGate({
      resolve: async () => ({
        organization: { featureFlags: { runResidencyEnabled: true, activeRunStoreEnabled: true } },
      }),
    });
    await expect(
      inScope({ environmentId: "env_1", featureFlags: null }, () => gate.organizationOpens())
    ).resolves.toBe(false);
    expect(lookups).toEqual([]);
  });

  // Catches: a failed look-up read as a closed gate, which would hide an enrolled organisation's runs.
  it("rejects with the look-up's error", async () => {
    const failure = new Error("control plane down");
    const { gate } = countingGate({ resolve: () => Promise.reject(failure) });
    await expect(inScope({ environmentId: "env_1" }, () => gate.organizationOpens())).rejects.toBe(
      failure
    );
  });

  // Catches: a throw while deciding failing the operation, or passing without its one warning.
  it("resolves false and warns once when the global-flags reader throws", async () => {
    const warn = vi.spyOn(logger, "warn");
    try {
      const { gate } = countingGate({
        readGlobalFlags: () => {
          throw new Error("registry broken");
        },
      });
      const ctx = { environmentId: "env_1", featureFlags: { activeRunStoreEnabled: true } };
      await expect(inScope(ctx, () => gate.organizationOpens())).resolves.toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith("runResidency.gate_failed", { error: "registry broken" });
    } finally {
      warn.mockRestore();
    }
  });

  // Catches: the gate warning on a decision that did not throw.
  it("logs nothing when opening or closing without a throw", async () => {
    const warn = vi.spyOn(logger, "warn");
    try {
      const { gate } = countingGate({});
      for (const [, featureFlags] of organizations) {
        await inScope({ environmentId: "env_1", featureFlags }, () => gate.organizationOpens());
      }
      expect(warn).toHaveBeenCalledTimes(0);
    } finally {
      warn.mockRestore();
    }
  });

  const ARCHIVE_ON = { archiveStoreEnabled: true, archiveReadPathEnabled: true };

  // Catches: the archive decision reading one flag, reading it by truthiness, or reading the switch.
  it("archiveFlagsOn() reads both archive flags by name, override then global", async () => {
    const switches: Array<Record<string, unknown>> = [
      {},
      { runResidencyEnabled: true, activeRunStoreEnabled: true },
      { runResidencyEnabled: false, activeRunStoreEnabled: false },
    ];
    const cases: Array<[string, Record<string, unknown>, unknown, boolean]> = [
      ["both on", {}, ARCHIVE_ON, true],
      ["store flag absent", {}, { archiveReadPathEnabled: true }, false],
      ["read path flag absent", {}, { archiveStoreEnabled: true }, false],
      ["store flag false", {}, { ...ARCHIVE_ON, archiveStoreEnabled: false }, false],
      ["read path flag false", {}, { ...ARCHIVE_ON, archiveReadPathEnabled: false }, false],
      ["store flag a string", {}, { ...ARCHIVE_ON, archiveStoreEnabled: "true" }, false],
      ["read path flag a string", {}, { ...ARCHIVE_ON, archiveReadPathEnabled: "true" }, false],
      ["null flags", {}, null, false],
      ["no override, both on globally", ARCHIVE_ON, {}, true],
      ["store flag overridden off", ARCHIVE_ON, { archiveStoreEnabled: false }, false],
      ["read path flag overridden off", ARCHIVE_ON, { archiveReadPathEnabled: false }, false],
    ];
    for (const [name, global, featureFlags, expected] of cases) {
      for (const flagsOfSwitch of switches) {
        const { gate, lookups } = countingGate({ global });
        const flags = featureFlags === null ? null : { ...flagsOfSwitch, ...featureFlags };
        const ctx = { organizationId: "org_1", environmentId: "env_1", featureFlags: flags };
        const answer = await inScope(ctx, () => gate.archiveFlagsOn());
        expect({ name, flags, answer, lookups }).toEqual({
          name,
          flags,
          answer: expected,
          lookups: [],
        });
      }
    }
  });

  // Catches: the archive decision answering, or looking up, for a call with no environment.
  it.each<[string, OrganizationContext | undefined]>([
    ["no scope", undefined],
    ["an empty scope", {}],
    [
      "a scope with flags but no environment",
      { organizationId: "org_1", featureFlags: ARCHIVE_ON },
    ],
  ])("archiveFlagsOn() is false with %s", async (_name, ctx) => {
    const { gate, lookups } = countingGate({
      global: ARCHIVE_ON,
      resolve: async () => ({ organization: { featureFlags: ARCHIVE_ON } }),
    });
    await expect(inScope(ctx, () => gate.archiveFlagsOn())).resolves.toBe(false);
    expect(lookups).toEqual([]);
  });

  // Catches: archiveFlagsOn() looking up apart from organizationOpens(), or caching across scopes.
  it("archiveFlagsOn() shares the scope's one look-up with organizationOpens()", async () => {
    for (const [looked, expected] of [
      [{ runResidencyEnabled: true, activeRunStoreEnabled: true, ...ARCHIVE_ON }, true],
      [{ runResidencyEnabled: true, activeRunStoreEnabled: true }, false],
    ] as const) {
      const { gate, lookups } = countingGate({
        resolve: async () => ({ organization: { featureFlags: looked } }),
      });
      const ask = async () => [await gate.organizationOpens(), await gate.archiveFlagsOn()];
      await expect(inScope({ environmentId: "env_1" }, ask)).resolves.toEqual([true, expected]);
      expect(lookups).toEqual(["env_1"]);
      await expect(inScope({ environmentId: "env_1" }, ask)).resolves.toEqual([true, expected]);
      expect(lookups).toEqual(["env_1", "env_1"]);
    }

    const missing = countingGate({ global: ARCHIVE_ON });
    await expect(
      inScope({ environmentId: "env_gone" }, () => missing.gate.archiveFlagsOn())
    ).resolves.toBe(false);
    expect(missing.lookups).toEqual(["env_gone"]);

    const failure = new Error("control plane down");
    const failing = countingGate({ resolve: () => Promise.reject(failure) });
    await expect(
      inScope({ environmentId: "env_1" }, () => failing.gate.archiveFlagsOn())
    ).rejects.toBe(failure);
  });

  // Catches: a throw while reading the archive flags failing the read, or passing without one warning.
  it("archiveFlagsOn() resolves false and warns once when the global-flags reader throws", async () => {
    const warn = vi.spyOn(logger, "warn");
    try {
      const { gate } = countingGate({
        readGlobalFlags: () => {
          throw new Error("registry broken");
        },
      });
      const ctx = { environmentId: "env_1", featureFlags: ARCHIVE_ON };
      await expect(inScope(ctx, () => gate.archiveFlagsOn())).resolves.toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith("runResidency.gate_failed", { error: "registry broken" });

      warn.mockClear();
      const quiet = countingGate({});
      for (const featureFlags of [ARCHIVE_ON, {}, null]) {
        await inScope({ environmentId: "env_1", featureFlags }, () => quiet.gate.archiveFlagsOn());
      }
      expect(warn).toHaveBeenCalledTimes(0);
    } finally {
      warn.mockRestore();
    }
  });

  // Catches: the routing and the real gate together asking the archive without both flags, for an
  // organisation whose switch was never on, or more than once per read.
  it("asks a registered archive on an id-less read only when the gate is open and both flags are on", async () => {
    const read = async (featureFlags: unknown, resolved?: unknown) => {
      const log: string[] = [];
      const standIn = (slot: string) =>
        ({
          findRuns: async () => {
            log.push(slot);
            return [];
          },
        }) as unknown as RunStore;
      const { gate, lookups } = countingGate({
        resolve: async () => ({ organization: { featureFlags: resolved } }),
      });
      const router = new RoutingRunStore({
        new: standIn("new"),
        legacy: standIn("legacy"),
        shards: [{ key: MEMORYDB_SHARD_KEY, store: standIn("m") }],
        archive: standIn("archive"),
        memoryDbGate: gate,
      });
      const ctx: OrganizationContext = { environmentId: "env_1", featureFlags };
      await organizationContext.run(ctx, () => router.findRuns({ where: { status: "PENDING" } }));
      return { asked: [...log].sort(), lookups };
    };
    const on = { runResidencyEnabled: true, activeRunStoreEnabled: true };

    expect(await read({ ...on, ...ARCHIVE_ON })).toEqual({
      asked: ["archive", "legacy", "m", "new"],
      lookups: [],
    });
    for (const flags of [
      { ...on, archiveStoreEnabled: true },
      { ...on, archiveReadPathEnabled: true },
      { ...on, ...ARCHIVE_ON, archiveStoreEnabled: false },
      { ...on, ...ARCHIVE_ON, archiveReadPathEnabled: false },
    ]) {
      expect({ flags, ...(await read(flags)) }).toEqual({
        flags,
        asked: ["legacy", "m", "new"],
        lookups: [],
      });
    }
    expect(await read({ activeRunStoreEnabled: true, ...ARCHIVE_ON })).toEqual({
      asked: ["legacy", "new"],
      lookups: [],
    });
    expect(await read(undefined, { ...on, ...ARCHIVE_ON })).toEqual({
      asked: ["archive", "legacy", "m", "new"],
      lookups: ["env_1"],
    });
  });
});

describe("splitRunStoreDeps", () => {
  // Catches: the runStore singleton building its router with no gate, or a gate whose look-up
  // does not reach the control-plane resolver.
  postgresTest(
    "gives the singleton a gate that looks up an environment's flags through the control-plane resolver",
    async ({ prisma }) => {
      db.client = prisma;
      const organization = await prisma.organization.create({
        data: {
          title: "Gate org",
          slug: "gate-org",
          featureFlags: { runResidencyEnabled: true, activeRunStoreEnabled: true },
        },
      });
      const project = await prisma.project.create({
        data: {
          name: "Gate project",
          slug: "gate-project",
          externalRef: "proj_gate",
          organizationId: organization.id,
        },
      });
      const environment = await prisma.runtimeEnvironment.create({
        data: {
          type: "DEVELOPMENT",
          slug: "dev",
          projectId: project.id,
          organizationId: organization.id,
          apiKey: "tr_dev_gate",
          pkApiKey: "pk_dev_gate",
          shortcode: "short_gate",
        },
      });
      const stub = {} as never;
      const deps = splitRunStoreDeps({
        newWriter: stub,
        newReplica: stub,
        legacyWriter: stub,
        legacyReplica: stub,
        shardHandles: [],
      });

      expect(deps.memoryDbGate).toBeDefined();
      await expect(
        organizationContext.run({ environmentId: environment.id }, () =>
          deps.memoryDbGate!.organizationOpens()
        )
      ).resolves.toBe(true);
      await expect(
        organizationContext.run({ environmentId: "env_missing" }, () =>
          deps.memoryDbGate!.organizationOpens()
        )
      ).resolves.toBe(false);
    }
  );
});

describe("checkpointStoreEnabled flag", () => {
  // Catches: a coercing schema that turns the string "false" on, or the key unknown or locked.
  it("is registered as a strict boolean flag, settable per organization and globally", () => {
    expect(FEATURE_FLAG.checkpointStoreEnabled).toBe("checkpointStoreEnabled");
    const schema = FeatureFlagCatalog[FEATURE_FLAG.checkpointStoreEnabled];
    expect(schema.safeParse(true).success).toBe(true);
    expect(schema.safeParse(false).success).toBe(true);
    expect(schema.safeParse("false").success).toBe(false);
    expect(schema.safeParse("true").success).toBe(false);
    const stored = parseStoredOrgFlags({ checkpointStoreEnabled: true });
    expect(stored.valid).toEqual({ checkpointStoreEnabled: true });
    expect(stored.unknownKeys).not.toHaveProperty("checkpointStoreEnabled");
    expect(GLOBAL_LOCKED_FLAGS).not.toContain(FEATURE_FLAG.checkpointStoreEnabled);
    expect(ORG_LOCKED_FLAGS).not.toContain(FEATURE_FLAG.checkpointStoreEnabled);
  });
});

describe("outflowEnabled flag", () => {
  // Catches: the key missing from the catalogue, or a coercing schema that reads "true" or "false" as on.
  it("is in the catalogue as a strict boolean, editable as a boolean", () => {
    expect(FEATURE_FLAG.outflowEnabled).toBe("outflowEnabled");
    const schema = FeatureFlagCatalog[FEATURE_FLAG.outflowEnabled];
    expect(schema.safeParse(true)).toEqual({ success: true, data: true });
    expect(schema.safeParse(false)).toEqual({ success: true, data: false });
    for (const value of ["true", "false", 1, 0, null]) {
      expect(schema.safeParse(value).success).toBe(false);
    }

    const partial = validatePartialFeatureFlags({ outflowEnabled: true });
    expect(partial.success).toBe(true);
    expect(partial.data).toEqual({ outflowEnabled: true });

    expect(getAllFlagControlTypes().outflowEnabled).toEqual({ type: "boolean" });

    expect(parseStoredOrgFlags({ outflowEnabled: false })).toEqual({
      valid: { outflowEnabled: false },
      invalid: {},
      unknownKeys: {},
    });
    expect(parseStoredOrgFlags({ outflowEnabled: "true" })).toEqual({
      valid: {},
      invalid: { outflowEnabled: "true" },
      unknownKeys: {},
    });
  });
});

describe("createOutflowDecision", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  type Parent = (organizationId: string, organizationFlags: unknown) => boolean | Promise<boolean>;

  const ALL_ON = { outflowEnabled: true, archiveStoreEnabled: true, archiveReadPathEnabled: true };

  function countingOrgClient(prisma: PrismaClient) {
    const lookups = { count: 0, failing: false };
    const client = {
      organization: {
        findFirst: (args: unknown) => {
          lookups.count++;
          if (lookups.failing) return Promise.reject(new Error("lookup failed"));
          return (prisma.organization.findFirst as (a: unknown) => unknown)(args);
        },
      },
    } as unknown as Pick<PrismaClient, "organization">;
    return { client, lookups };
  }

  async function createOrg(prisma: PrismaClient, featureFlags?: Record<string, boolean | string>) {
    const slug = `org-${Math.random().toString(36).slice(2, 10)}`;
    return prisma.organization.create({ data: { title: slug, slug, featureFlags } });
  }

  function isOn(flags: unknown, key: string) {
    return (
      typeof flags === "object" &&
      flags !== null &&
      (flags as Record<string, unknown>)[key] === true
    );
  }

  /** A decision over a counting client, a settable global value and two counting stand-in parents. */
  function setUp(
    prisma: PrismaClient,
    options: {
      parentsAnswer?: boolean;
      archiveStoreEnabled?: Parent;
      archiveReadPathEnabled?: Parent;
      lookupTimeoutMs?: number;
    } = {}
  ) {
    const { client, lookups } = countingOrgClient(prisma);
    const calls = { archive: [] as [string, unknown][], readPath: [] as [string, unknown][] };
    const state: { global: { outflowEnabled?: boolean } | undefined } = { global: {} };
    const decide = createOutflowDecision({
      readGlobalFlags: () => state.global,
      prisma: client,
      lookupTimeoutMs: options.lookupTimeoutMs,
      archiveStoreEnabled: (organizationId, flags) => {
        calls.archive.push([organizationId, flags]);
        if (options.archiveStoreEnabled) return options.archiveStoreEnabled(organizationId, flags);
        return options.parentsAnswer ?? isOn(flags, "archiveStoreEnabled");
      },
      archiveReadPathEnabled: (organizationId, flags) => {
        calls.readPath.push([organizationId, flags]);
        if (options.archiveReadPathEnabled)
          return options.archiveReadPathEnabled(organizationId, flags);
        return options.parentsAnswer ?? isOn(flags, "archiveReadPathEnabled");
      },
    });
    return { decide, lookups, calls, state };
  }

  // Catches: a run moved when any one of the three flags is off for its organization.
  postgresTest("answers move only when all three flags are on", async ({ prisma }) => {
    const { decide } = setUp(prisma);

    for (const outflowEnabled of [true, false]) {
      for (const archiveStoreEnabled of [true, false]) {
        for (const archiveReadPathEnabled of [true, false]) {
          const flags = { outflowEnabled, archiveStoreEnabled, archiveReadPathEnabled };
          const org = await createOrg(prisma, flags);
          await expect(decide(org.id), JSON.stringify(flags)).resolves.toBe(
            outflowEnabled && archiveStoreEnabled && archiveReadPathEnabled
          );
        }
      }
    }
  });

  // Catches: the parents consulted before this flag, or the read path's asked when the archive's said no.
  postgresTest("with this flag off, calls neither parent", async ({ prisma }) => {
    const parentsOn = { archiveStoreEnabled: true, archiveReadPathEnabled: true };
    const off = await createOrg(prisma, { ...parentsOn, outflowEnabled: false });
    const absent = await createOrg(prisma, parentsOn);
    const archiveOff = await createOrg(prisma, {
      outflowEnabled: true,
      archiveStoreEnabled: false,
      archiveReadPathEnabled: true,
    });
    const { decide, calls } = setUp(prisma);

    await expect(decide(off.id)).resolves.toBe(false);
    await expect(decide(absent.id)).resolves.toBe(false);
    expect(calls).toEqual({ archive: [], readPath: [] });

    await expect(decide(archiveOff.id)).resolves.toBe(false);
    expect(calls.archive.length).toBe(1);
    expect(calls.readPath.length).toBe(0);
  });

  // Catches: the global value beating the override, a rejected override read as on, a missing
  // global value read as on, or the global value cached with the organization's flags.
  postgresTest("resolves the override, then the global value, then off", async ({ prisma }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { decide, lookups, state } = setUp(prisma, { parentsAnswer: true });
    const overrideOn = await createOrg(prisma, { outflowEnabled: true });
    const overrideOff = await createOrg(prisma, { outflowEnabled: false });
    const noOverride = await createOrg(prisma, {});
    const rejected = await createOrg(prisma, { outflowEnabled: "true" });
    const nullFlags = await createOrg(prisma);

    const cases: [string, { outflowEnabled?: boolean } | undefined, boolean][] = [
      [overrideOn.id, { outflowEnabled: false }, true],
      [overrideOff.id, { outflowEnabled: true }, false],
      [noOverride.id, { outflowEnabled: true }, true],
      [noOverride.id, { outflowEnabled: false }, false],
      [noOverride.id, undefined, false],
      [rejected.id, { outflowEnabled: false }, false],
      [rejected.id, { outflowEnabled: true }, true],
      [nullFlags.id, { outflowEnabled: true }, true],
    ];
    for (const [organizationId, global, expected] of cases) {
      state.global = global;
      await expect(decide(organizationId), JSON.stringify(global)).resolves.toBe(expected);
    }
    expect(lookups.count).toBe(5);

    state.global = { outflowEnabled: false };
    await expect(decide(nullFlags.id)).resolves.toBe(false);
    expect(lookups.count).toBe(5);
  });

  // Catches: a lookup per flag or per concurrent call, the parents given other flags than the
  // stored ones, or `undefined` passed for an organization without flags.
  postgresTest("one lookup per organization, shared by the three flags", async ({ prisma }) => {
    const org = await createOrg(prisma, ALL_ON);
    const stored = (await prisma.organization.findFirstOrThrow({ where: { id: org.id } }))
      .featureFlags;
    const all = setUp(prisma);
    await expect(all.decide(org.id)).resolves.toBe(true);
    expect(all.lookups.count).toBe(1);
    expect(all.calls).toEqual({ archive: [[org.id, stored]], readPath: [[org.id, stored]] });

    const nullFlags = await createOrg(prisma);
    for (const organizationId of [nullFlags.id, "org_with_no_row"]) {
      const { decide, calls, state } = setUp(prisma, { parentsAnswer: true });
      state.global = { outflowEnabled: true };
      await expect(decide(organizationId)).resolves.toBe(true);
      expect(calls.archive).toEqual([[organizationId, null]]);
      expect(calls.readPath).toEqual([[organizationId, null]]);
      expect(calls.archive[0][1]).toBe(null);
      expect(calls.readPath[0][1]).toBe(null);
    }

    const concurrent = setUp(prisma);
    const answers = await Promise.all(Array.from({ length: 20 }, () => concurrent.decide(org.id)));
    expect(answers).toEqual(Array.from({ length: 20 }, () => true));
    expect(concurrent.lookups.count).toBe(1);

    const other = await createOrg(prisma, ALL_ON);
    const two = setUp(prisma);
    await two.decide(org.id);
    await two.decide(other.id);
    expect(two.lookups.count).toBe(2);
  });

  // Catches: a cache that never expires, expires early, or outlives 5 seconds.
  postgresTest("caches the organization's flags for 5 seconds", async ({ prisma }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const org = await createOrg(prisma, ALL_ON);
    const { decide, lookups } = setUp(prisma);

    await expect(decide(org.id)).resolves.toBe(true);
    expect(lookups.count).toBe(1);

    await prisma.organization.update({
      where: { id: org.id },
      data: { featureFlags: { ...ALL_ON, outflowEnabled: false } },
    });
    vi.advanceTimersByTime(4_999);
    await expect(decide(org.id)).resolves.toBe(true);
    expect(lookups.count).toBe(1);

    vi.advanceTimersByTime(1);
    await expect(decide(org.id)).resolves.toBe(false);
    expect(lookups.count).toBe(2);
  });

  // Catches: a failed lookup or a failing parent moving runs (fail open), rejecting into the
  // worker, or a lookup per call during an outage.
  postgresTest("a failure answers do not move and never rejects", async ({ prisma }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const org = await createOrg(prisma, ALL_ON);
    // Everything but the lookup says move, so only the failure can answer false.
    const { decide, lookups, state } = setUp(prisma, { parentsAnswer: true });
    state.global = { outflowEnabled: true };

    lookups.failing = true;
    const answers = await Promise.all([1, 2, 3].map(() => decide(org.id)));
    expect(answers).toEqual([false, false, false]);
    expect(lookups.count).toBe(1);

    vi.advanceTimersByTime(4_999);
    await expect(decide(org.id)).resolves.toBe(false);
    expect(lookups.count).toBe(1);

    lookups.failing = false;
    vi.advanceTimersByTime(1);
    await expect(decide(org.id)).resolves.toBe(true);
    expect(lookups.count).toBe(2);

    const throwing = setUp(prisma, {
      archiveStoreEnabled: () => {
        throw new Error("parent failed");
      },
    });
    await expect(throwing.decide(org.id)).resolves.toBe(false);

    const rejecting = setUp(prisma, {
      archiveStoreEnabled: () => Promise.reject(new Error("parent failed")),
    });
    await expect(rejecting.decide(org.id)).resolves.toBe(false);

    const rejectingReadPath = setUp(prisma, {
      archiveReadPathEnabled: () => Promise.reject(new Error("parent failed")),
    });
    await expect(rejectingReadPath.decide(org.id)).resolves.toBe(false);
    expect(rejectingReadPath.calls.archive.length).toBe(1);
  });

  // Catches: a lookup on a connection gone silent holding the decision until the driver gives up
  // (no answer within 75 s on a real client), instead of answering do not move at the timeout and
  // caching that like a failed lookup (not as a missing override, which the global value would turn
  // into move), or ignoring the timeout it is given.
  postgresTest(
    "a lookup on a silent connection answers do not move at the timeout",
    async ({ prisma, postgresContainer }) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const org = await createOrg(prisma, ALL_ON);
      const proxy = await startSilentProxy(postgresContainer.getConnectionUri());
      const silentClient = new PrismaClient({ datasources: { db: { url: proxy.url } } });
      try {
        await silentClient.$queryRaw`SELECT 1`;
        const { decide, lookups, state } = setUp(silentClient, {
          parentsAnswer: true,
          lookupTimeoutMs: 500,
        });
        // Everything but the lookup says move, so only the timeout can answer false.
        state.global = { outflowEnabled: true };
        proxy.silence();

        // Well under the 5 s default, so only the 500 ms timeout given can answer in time.
        const answers = await Promise.race([
          Promise.all([1, 2, 3].map(() => decide(org.id))),
          setTimeout(2_000, "still waiting" as const),
        ]);
        expect(answers, "the lookup waited on the silent connection").toEqual([
          false,
          false,
          false,
        ]);
        expect(lookups.count).toBe(1);

        vi.advanceTimersByTime(4_999);
        await expect(decide(org.id)).resolves.toBe(false);
        expect(lookups.count).toBe(1);
      } finally {
        await proxy.close();
        await silentClient.$disconnect();
      }
    }
  );

  // Catches: a failed lookup whose entry was evicted at capacity coming back when it settles and
  // evicting another organization's live entry, which then looks up again.
  postgresTest(
    "a failure evicted at capacity does not evict another organization's entry",
    async ({ prisma, postgresContainer }) => {
      const proxy = await startSilentProxy(postgresContainer.getConnectionUri());
      const silentClient = new PrismaClient({ datasources: { db: { url: proxy.url } } });
      try {
        await silentClient.$queryRaw`SELECT 1`;
        // Only the failing organization's lookup goes over the silenced connection.
        const routed = {
          organization: {
            findFirst: (args: { where: { id: string } }) =>
              (args.where.id === "org_failing" ? silentClient : prisma).organization.findFirst(
                args
              ),
          },
        } as unknown as PrismaClient;
        // Frozen so no entry expires while the cache fills: only eviction can force a new lookup.
        vi.useFakeTimers({ toFake: ["Date"] });
        // Far past the test's length, so only the cut connection can fail the lookup.
        const { decide, lookups, state } = setUp(routed, {
          parentsAnswer: true,
          lookupTimeoutMs: 60_000,
        });
        state.global = { outflowEnabled: true };
        proxy.silence();

        const failing = decide("org_failing");
        // Organizations with no row, cheap to look up. The last fills the cache past its cap of
        // 10,000 and evicts the failing lookup, the oldest entry, while it still waits.
        const others = Array.from({ length: 10_000 }, (_, i) => `org_${i}`);
        for (let i = 0; i < others.length; i += 1_000) {
          const batch = others.slice(i, i + 1_000);
          await expect(Promise.all(batch.map((id) => decide(id)))).resolves.toEqual(
            batch.map(() => true)
          );
        }
        await expect(
          Promise.race([failing, setTimeout(0, "waiting" as const)]),
          "the failing lookup settled before the cache filled"
        ).resolves.toBe("waiting");

        proxy.cut();
        await expect(failing).resolves.toBe(false);
        expect(lookups.count).toBe(10_001);

        await expect(decide(others[0])).resolves.toBe(true);
        expect(lookups.count, "the oldest live entry was evicted").toBe(10_001);
      } finally {
        await proxy.close();
        await silentClient.$disconnect();
      }
    }
  );

  // Catches: a timed-out lookup's failure expiring as it settles when the timeout is as long as the
  // cache lifetime, so the next decision looks up again while the first query still runs.
  postgresTest(
    "a timed-out lookup is cached as a failure for 5 seconds from the timeout",
    async ({ prisma, postgresContainer }) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const org = await createOrg(prisma, ALL_ON);
      const proxy = await startSilentProxy(postgresContainer.getConnectionUri());
      const silentClient = new PrismaClient({ datasources: { db: { url: proxy.url } } });
      try {
        await silentClient.$queryRaw`SELECT 1`;
        const { decide, lookups, state } = setUp(silentClient, {
          parentsAnswer: true,
          lookupTimeoutMs: 200,
        });
        state.global = { outflowEnabled: true };
        proxy.silence();
        const answered = (decision: Promise<boolean>) =>
          Promise.race([decision, setTimeout(2_000, "still waiting" as const)]);

        const first = decide(org.id);
        // The cache clock moves the whole lifetime before the timeout fires, as it would with a
        // timeout as long as the lifetime.
        vi.advanceTimersByTime(5_000);
        await expect(answered(first), "the lookup ignored its timeout").resolves.toBe(false);
        expect(lookups.count).toBe(1);

        vi.advanceTimersByTime(4_000);
        const fourSecondsLater = decide(org.id);
        expect(lookups.count, "looked up again within the failure's lifetime").toBe(1);
        await expect(fourSecondsLater).resolves.toBe(false);

        vi.advanceTimersByTime(1_000);
        const afterTheLifetime = decide(org.id);
        expect(lookups.count).toBe(2);
        await expect(answered(afterTheLifetime)).resolves.toBe(false);
      } finally {
        await proxy.close();
        await silentClient.$disconnect();
      }
    }
  );
});

/**
 * A TCP proxy to Postgres that, once silenced, keeps every connection open and passes no byte, until
 * cut closes them all. `heldRequest` resolves when a client first sends bytes while silenced, before
 * any cut, so a test can cut a connection with a query in flight rather than an idle one.
 */
async function startSilentProxy(targetUri: string) {
  const target = new URL(targetUri);
  let silent = false;
  let wasCut = false;
  let requestHeld!: () => void;
  const heldRequest = new Promise<void>((resolve) => {
    requestHeld = resolve;
  });
  const sockets = new Set<net.Socket>();
  const server = net.createServer((downstream) => {
    const upstream = net.connect(Number(target.port), target.hostname);
    for (const [from, to] of [
      [downstream, upstream],
      [upstream, downstream],
    ]) {
      sockets.add(from);
      from.on("data", (chunk) => {
        if (!silent) to.write(chunk);
        else if (from === downstream && !wasCut) requestHeld();
      });
      from.on("error", () => {});
      from.on("close", () => to.destroy());
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const proxied = new URL(targetUri);
  proxied.hostname = "127.0.0.1";
  proxied.port = String((server.address() as net.AddressInfo).port);
  return {
    url: proxied.toString(),
    silence: () => {
      silent = true;
    },
    heldRequest,
    cut: () => {
      wasCut = true;
      for (const socket of sockets) socket.destroy();
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("archiveStoreEnabled flag", () => {
  // Catches: the key missing from the catalogue, or a coercing schema that reads "true" or "false" as on.
  it("is in the catalogue as a strict boolean, editable as a boolean", () => {
    expect(FEATURE_FLAG.archiveStoreEnabled).toBe("archiveStoreEnabled");
    const schema = FeatureFlagCatalog[FEATURE_FLAG.archiveStoreEnabled];
    expect(schema.safeParse(true)).toEqual({ success: true, data: true });
    expect(schema.safeParse(false)).toEqual({ success: true, data: false });
    for (const value of ["true", "false", 1, 0, null]) {
      expect(schema.safeParse(value).success).toBe(false);
    }

    const partial = validatePartialFeatureFlags({ archiveStoreEnabled: true });
    expect(partial.success).toBe(true);
    expect(partial.data).toEqual({ archiveStoreEnabled: true });

    expect(getAllFlagControlTypes().archiveStoreEnabled).toEqual({ type: "boolean" });
  });

  // Catches: an org override stored as an unknown key, or a string "true" accepted as on.
  it("keeps an org override only as a real boolean", () => {
    expect(parseStoredOrgFlags({ archiveStoreEnabled: false })).toEqual({
      valid: { archiveStoreEnabled: false },
      invalid: {},
      unknownKeys: {},
    });
    expect(parseStoredOrgFlags({ archiveStoreEnabled: "true" })).toEqual({
      valid: {},
      invalid: { archiveStoreEnabled: "true" },
      unknownKeys: {},
    });

    expect(mergeReplacedOrgFlags({ archiveStoreEnabled: true }, {})).toEqual({
      success: true,
      flags: { archiveStoreEnabled: true },
    });
    expect(mergeReplacedOrgFlags({ archiveStoreEnabled: "true" }, {})).toEqual({
      success: false,
      rejectedKeys: ["archiveStoreEnabled"],
    });
  });

  // Catches: the global value beating the override, an unparseable override read as on, a missing
  // global value read as on, a lookup when the flags are passed, one org's value read for another, a
  // cached override, or a failed lookup swallowed.
  postgresTest(
    "the resolver answers the org override, then the global value, then off, reading the org only when its flags are not passed",
    async ({ prisma, postgresContainer }) => {
      const lookups = { count: 0 };
      // Counts every lookup and sends it to the client in use, the test database unless a step
      // swaps in a client whose connection fails.
      let lookupClient: Pick<PrismaClient, "organization"> = prisma;
      const client = {
        organization: {
          findFirst: (args: unknown) => {
            lookups.count++;
            return (lookupClient.organization.findFirst as (a: unknown) => unknown)(args);
          },
        },
      } as unknown as Pick<PrismaClient, "organization">;
      let global: { archiveStoreEnabled?: boolean } | undefined;
      const enabled = createArchiveStoreEnabledResolver(() => global, client);

      // `stored` absent: a new organization whose flags were never set. `passed` absent: the
      // resolver is called with the id alone. `missingOrg`: an id no organization has.
      type Row = {
        name: string;
        stored?: unknown;
        passed?: unknown;
        missingOrg?: true;
        global: boolean | undefined;
        answer: boolean;
        queries: number;
      };
      const rows: Row[] = [
        { name: "nothing anywhere", global: undefined, answer: false, queries: 1 },
        { name: "global on", global: true, answer: true, queries: 1 },
        { name: "override on, global off", stored: true, global: false, answer: true, queries: 1 },
        { name: "override off, global on", stored: false, global: true, answer: false, queries: 1 },
        {
          name: "string override, global on",
          stored: "true",
          global: true,
          answer: true,
          queries: 1,
        },
        {
          name: "string override, no global",
          stored: "true",
          global: undefined,
          answer: false,
          queries: 1,
        },
        {
          name: "passed flags win over stored",
          stored: true,
          passed: {},
          global: false,
          answer: false,
          queries: 0,
        },
        {
          name: "passed override on",
          passed: { archiveStoreEnabled: true },
          global: false,
          answer: true,
          queries: 0,
        },
        { name: "passed null", passed: null, global: true, answer: true, queries: 0 },
        { name: "unknown organization", missingOrg: true, global: true, answer: true, queries: 1 },
      ];

      async function createOrg(stored: { value: unknown } | undefined) {
        const slug = `org-${Math.random().toString(36).slice(2, 10)}`;
        const org = await prisma.organization.create({ data: { title: slug, slug } });
        if (stored) {
          await prisma.organization.update({
            where: { id: org.id },
            data: { featureFlags: { archiveStoreEnabled: stored.value as boolean | string } },
          });
        }
        return org.id;
      }

      async function expectUntouched(id: string, stored: { value: unknown } | undefined) {
        expect(await prisma.featureFlag.count()).toBe(0);
        const row = await prisma.organization.findFirstOrThrow({ where: { id } });
        expect(row.featureFlags).toEqual(stored ? { archiveStoreEnabled: stored.value } : null);
      }

      for (const row of rows) {
        const stored = "stored" in row ? { value: row.stored } : undefined;
        const id = row.missingOrg ? "no-such-organization" : await createOrg(stored);
        global = row.global === undefined ? undefined : { archiveStoreEnabled: row.global };
        lookups.count = 0;
        const answer = "passed" in row ? await enabled(id, row.passed) : await enabled(id);
        expect(answer, row.name).toBe(row.answer);
        expect(lookups.count, row.name).toBe(row.queries);
        if (row.missingOrg) {
          expect(await prisma.featureFlag.count()).toBe(0);
        } else {
          await expectUntouched(id, stored);
        }
      }

      // Turning it on for one organization affects no other.
      const onOrg = await createOrg({ value: true });
      const otherOrg = await createOrg(undefined);
      global = undefined;
      lookups.count = 0;
      expect(await enabled(onOrg)).toBe(true);
      expect(await enabled(otherOrg)).toBe(false);
      expect(lookups.count).toBe(2);
      await expectUntouched(onOrg, { value: true });
      await expectUntouched(otherOrg, undefined);

      // Nothing is cached: a changed override is read on the next call, one lookup per call.
      const changing = await createOrg({ value: true });
      global = { archiveStoreEnabled: false };
      lookups.count = 0;
      expect(await enabled(changing)).toBe(true);
      await prisma.organization.update({
        where: { id: changing },
        data: { featureFlags: { archiveStoreEnabled: false } },
      });
      expect(await enabled(changing)).toBe(false);
      await prisma.organization.update({
        where: { id: changing },
        data: { featureFlags: { archiveStoreEnabled: true } },
      });
      expect(await enabled(changing)).toBe(true);
      expect(lookups.count).toBe(3);

      // A failed lookup rejects the call, not an answer from the global value: the lookup goes
      // over a connection that is cut while the query waits on it.
      const proxy = await startSilentProxy(postgresContainer.getConnectionUri());
      const failingClient = new PrismaClient({ datasources: { db: { url: proxy.url } } });
      try {
        await failingClient.$queryRaw`SELECT 1`;
        lookupClient = failingClient;
        global = { archiveStoreEnabled: true };
        lookups.count = 0;
        proxy.silence();
        const failed = enabled(changing);
        // Raced with the lookup itself, so a lookup that fails before sending its query fails the
        // test with its own error rather than going unhandled while the test waits.
        await expect(
          Promise.race([
            proxy.heldRequest.then(() => "in flight" as const),
            failed.then(() => "answered" as const),
            setTimeout(5_000, "never sent" as const),
          ]),
          "the lookup's query did not reach the database before the cut"
        ).resolves.toBe("in flight");
        await expect(
          Promise.race([failed, setTimeout(0, "waiting" as const)]),
          "the lookup answered without the database"
        ).resolves.toBe("waiting");
        proxy.cut();
        await expect(failed).rejects.toThrow();
        expect(lookups.count).toBe(1);
      } finally {
        lookupClient = prisma;
        await proxy.close();
        await failingClient.$disconnect();
      }
      expect(await enabled(changing)).toBe(true);
      expect(lookups.count).toBe(2);
    }
  );
});
