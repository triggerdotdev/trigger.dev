// The active mint-shard list lives in the control-plane database, not in the environment: a
// rolling deploy runs two environment values at once for hours, so only a shared row lets every
// pod agree on one list. A change must therefore read -> stamp -> write under an advisory lock,
// and must never be writable as a bare upsert from a request body. Real testcontainers Postgres.
import type { PrismaClient } from "@trigger.dev/database";
import { postgresTest } from "@internal/testcontainers";
import { describe, expect, vi } from "vitest";
import { FEATURE_FLAG, type FeatureFlagKey } from "~/v3/featureFlags";
import {
  applyGlobalGracedFlips,
  makeSetMultipleFlags,
  replaceGlobalFeatureFlags,
} from "~/v3/featureFlags.server";

vi.setConfig({ testTimeout: 60_000 });

const SET_KEYS: FeatureFlagKey[] = [
  FEATURE_FLAG.runOpsMintShardSet,
  FEATURE_FLAG.runOpsMintShardSetPrev,
  FEATURE_FLAG.runOpsMintShardSetFlippedAt,
];

const MINT_KIND_KEYS: FeatureFlagKey[] = [
  FEATURE_FLAG.runOpsMintKind,
  FEATURE_FLAG.runOpsMintKindPrev,
  FEATURE_FLAG.runOpsMintKindFlippedAt,
];

const CATALOG_KEYS: FeatureFlagKey[] = [
  ...SET_KEYS,
  ...MINT_KIND_KEYS,
  FEATURE_FLAG.mollifierEnabled,
];

const SWITCH_KEYS: FeatureFlagKey[] = [
  FEATURE_FLAG.runResidencyEnabled,
  FEATURE_FLAG.runResidencyEnabledPrev,
  FEATURE_FLAG.runResidencyEnabledFlippedAt,
];

const SWITCH_STAMPED_AT = "2026-01-01T00:00:00.000Z";

// Self-hosted with the lock left on: locked flags survive omission, everything else sweeps.
const SELF_HOSTED = { isManagedCloud: false, unlockLockedFlags: false } as const;

async function readFlags(
  prisma: PrismaClient,
  keys: FeatureFlagKey[]
): Promise<Record<string, unknown>> {
  const rows = await prisma.featureFlag.findMany({
    where: { key: { in: keys } },
    select: { key: true, value: true },
  });
  const m: Record<string, unknown> = {};
  for (const row of rows) m[row.key] = row.value;
  return m;
}

describe("applyGlobalGracedFlips — the shard-set list is stamped, not bare-written", () => {
  postgresTest("a genuine list change stamps prev + flippedAt", async ({ prisma }) => {
    await makeSetMultipleFlags(prisma)({ [FEATURE_FLAG.runOpsMintShardSet]: "a" });

    await applyGlobalGracedFlips(
      prisma,
      { [FEATURE_FLAG.runOpsMintShardSet]: "a,b" },
      () => 60_000
    );

    const m = await readFlags(prisma, SET_KEYS);
    expect(m[FEATURE_FLAG.runOpsMintShardSet]).toBe("a,b");
    expect(m[FEATURE_FLAG.runOpsMintShardSetPrev]).toBe("a");
    expect(typeof m[FEATURE_FLAG.runOpsMintShardSetFlippedAt]).toBe("string");
  });

  postgresTest("a first activation stamps an empty prev, which graces it", async ({ prisma }) => {
    await applyGlobalGracedFlips(prisma, { [FEATURE_FLAG.runOpsMintShardSet]: "a" }, () => 60_000);

    const m = await readFlags(prisma, SET_KEYS);
    expect(m[FEATURE_FLAG.runOpsMintShardSetPrev]).toBe("");
    expect(typeof m[FEATURE_FLAG.runOpsMintShardSetFlippedAt]).toBe("string");
  });

  postgresTest(
    "a reordered list is not a change, so the clock is not reset",
    async ({ prisma }) => {
      await applyGlobalGracedFlips(
        prisma,
        { [FEATURE_FLAG.runOpsMintShardSet]: "a,b" },
        () => 60_000
      );
      const first = await readFlags(prisma, SET_KEYS);

      await applyGlobalGracedFlips(
        prisma,
        { [FEATURE_FLAG.runOpsMintShardSet]: "b,a" },
        () => 60_000
      );
      const second = await readFlags(prisma, SET_KEYS);

      expect(second[FEATURE_FLAG.runOpsMintShardSetFlippedAt]).toBe(
        first[FEATURE_FLAG.runOpsMintShardSetFlippedAt]
      );
    }
  );

  postgresTest("both graced groups stamp in ONE save", async ({ prisma }) => {
    // A save that flips the kind and the list must not stamp one and lose the other.
    await makeSetMultipleFlags(prisma)({
      [FEATURE_FLAG.runOpsMintKind]: "cuid",
      [FEATURE_FLAG.runOpsMintShardSet]: "a",
    });

    await applyGlobalGracedFlips(
      prisma,
      {
        [FEATURE_FLAG.runOpsMintKind]: "runOpsId",
        [FEATURE_FLAG.runOpsMintShardSet]: "a,b",
      },
      () => 60_000
    );

    const m = await readFlags(prisma, [...SET_KEYS, ...MINT_KIND_KEYS]);
    expect(m[FEATURE_FLAG.runOpsMintKindPrev]).toBe("cuid");
    expect(m[FEATURE_FLAG.runOpsMintShardSetPrev]).toBe("a");
    expect(typeof m[FEATURE_FLAG.runOpsMintKindFlippedAt]).toBe("string");
    expect(typeof m[FEATURE_FLAG.runOpsMintShardSetFlippedAt]).toBe("string");
  });

  postgresTest("concurrent list changes do not interleave", async ({ prisma }) => {
    await makeSetMultipleFlags(prisma)({ [FEATURE_FLAG.runOpsMintShardSet]: "a" });

    await Promise.all([
      applyGlobalGracedFlips(prisma, { [FEATURE_FLAG.runOpsMintShardSet]: "a,b" }, () => 60_000),
      applyGlobalGracedFlips(prisma, { [FEATURE_FLAG.runOpsMintShardSet]: "a,c" }, () => 60_000),
    ]);

    const m = await readFlags(prisma, SET_KEYS);
    const set = m[FEATURE_FLAG.runOpsMintShardSet];
    const prev = m[FEATURE_FLAG.runOpsMintShardSetPrev];

    // The pair must be a consistent history, not a mix of the two writers. The winner's set is
    // one of the two, and prev is what the OTHER writer left behind: either the original "a", or
    // the loser's set when the loser committed first. "a,b" beside prev "a,b" would mean one
    // writer read its own uncommitted state, and prev naming the winner's own set is incoherent.
    expect(["a,b", "a,c"]).toContain(set);
    expect(["a", "a,b", "a,c"]).toContain(prev);
    expect(prev).not.toBe(set);
    expect(typeof m[FEATURE_FLAG.runOpsMintShardSetFlippedAt]).toBe("string");
  });
});

describe("replaceGlobalFeatureFlags — the admin page cannot bypass the stamp", () => {
  postgresTest("a list change through the page is stamped", async ({ prisma }) => {
    await makeSetMultipleFlags(prisma)({ [FEATURE_FLAG.runOpsMintShardSet]: "a" });

    await replaceGlobalFeatureFlags(prisma, {
      requestedFlags: { [FEATURE_FLAG.runOpsMintShardSet]: "a,b" },
      catalogKeys: CATALOG_KEYS,
      ...SELF_HOSTED,
      graceMsFor: () => 60_000,
    });

    const m = await readFlags(prisma, SET_KEYS);
    expect(m[FEATURE_FLAG.runOpsMintShardSet]).toBe("a,b");
    expect(m[FEATURE_FLAG.runOpsMintShardSetPrev]).toBe("a");
  });

  postgresTest("a body-supplied stamp is ignored and recomputed", async ({ prisma }) => {
    await makeSetMultipleFlags(prisma)({ [FEATURE_FLAG.runOpsMintShardSet]: "a" });

    await replaceGlobalFeatureFlags(prisma, {
      requestedFlags: {
        [FEATURE_FLAG.runOpsMintShardSet]: "a,b",
        [FEATURE_FLAG.runOpsMintShardSetPrev]: "zzz",
        [FEATURE_FLAG.runOpsMintShardSetFlippedAt]: "1999-01-01T00:00:00.000Z",
      },
      catalogKeys: CATALOG_KEYS,
      ...SELF_HOSTED,
      graceMsFor: () => 60_000,
    });

    const m = await readFlags(prisma, SET_KEYS);
    expect(m[FEATURE_FLAG.runOpsMintShardSetPrev]).toBe("a");
    expect(m[FEATURE_FLAG.runOpsMintShardSetFlippedAt]).not.toBe("1999-01-01T00:00:00.000Z");
  });

  postgresTest("a co-submitted flag does not disturb a resubmitted list", async ({ prisma }) => {
    await replaceGlobalFeatureFlags(prisma, {
      requestedFlags: { [FEATURE_FLAG.runOpsMintShardSet]: "a,b" },
      catalogKeys: CATALOG_KEYS,
      ...SELF_HOSTED,
      graceMsFor: () => 60_000,
    });
    const first = await readFlags(prisma, SET_KEYS);

    await replaceGlobalFeatureFlags(prisma, {
      requestedFlags: {
        [FEATURE_FLAG.runOpsMintShardSet]: "a,b",
        [FEATURE_FLAG.mollifierEnabled]: true,
      },
      catalogKeys: CATALOG_KEYS,
      ...SELF_HOSTED,
      graceMsFor: () => 60_000,
    });

    const m = await readFlags(prisma, SET_KEYS);
    expect(m[FEATURE_FLAG.runOpsMintShardSet]).toBe("a,b");
    // Resubmitting the same list is not a flip, so the cutover clock is not reset.
    expect(m[FEATURE_FLAG.runOpsMintShardSetFlippedAt]).toBe(
      first[FEATURE_FLAG.runOpsMintShardSetFlippedAt]
    );
  });

  // Catches: a co-submitted flag re-stamping, or dropping the stamp of, a resubmitted mint kind.
  postgresTest(
    "a co-submitted flag does not disturb a resubmitted mint kind",
    async ({ prisma }) => {
      await replaceGlobalFeatureFlags(prisma, {
        requestedFlags: { [FEATURE_FLAG.runOpsMintKind]: "runOpsId" },
        catalogKeys: CATALOG_KEYS,
        ...SELF_HOSTED,
        graceMsFor: () => 60_000,
      });
      const first = await readFlags(prisma, MINT_KIND_KEYS);

      await replaceGlobalFeatureFlags(prisma, {
        requestedFlags: {
          [FEATURE_FLAG.runOpsMintKind]: "runOpsId",
          [FEATURE_FLAG.mollifierEnabled]: true,
        },
        catalogKeys: CATALOG_KEYS,
        ...SELF_HOSTED,
        graceMsFor: () => 60_000,
      });

      const m = await readFlags(prisma, MINT_KIND_KEYS);
      expect(m[FEATURE_FLAG.runOpsMintKind]).toBe("runOpsId");
      expect(first[FEATURE_FLAG.runOpsMintKindFlippedAt]).toEqual(expect.any(String));
      expect(m[FEATURE_FLAG.runOpsMintKindPrev]).toBe(first[FEATURE_FLAG.runOpsMintKindPrev]);
      expect(m[FEATURE_FLAG.runOpsMintKindFlippedAt]).toBe(
        first[FEATURE_FLAG.runOpsMintKindFlippedAt]
      );
    }
  );

  postgresTest(
    "omitting the list DELETES it, so unset still turns minting off",
    async ({ prisma }) => {
      // The admin page's unset button omits the key. If the save skipped it, unset would be a
      // silent no-op and gen-2 minting would stay armed.
      await replaceGlobalFeatureFlags(prisma, {
        requestedFlags: { [FEATURE_FLAG.runOpsMintShardSet]: "a,b" },
        catalogKeys: CATALOG_KEYS,
        ...SELF_HOSTED,
        graceMsFor: () => 60_000,
      });

      await replaceGlobalFeatureFlags(prisma, {
        requestedFlags: {},
        catalogKeys: CATALOG_KEYS,
        ...SELF_HOSTED,
        graceMsFor: () => 60_000,
      });

      const m = await readFlags(prisma, SET_KEYS);
      // The stamp goes with it: a stamp without its list keeps being served for the whole window.
      expect(m[FEATURE_FLAG.runOpsMintShardSet]).toBeUndefined();
      expect(m[FEATURE_FLAG.runOpsMintShardSetPrev]).toBeUndefined();
      expect(m[FEATURE_FLAG.runOpsMintShardSetFlippedAt]).toBeUndefined();
    }
  );

  postgresTest("omitting the mint kind still deletes its trio", async ({ prisma }) => {
    await replaceGlobalFeatureFlags(prisma, {
      requestedFlags: { [FEATURE_FLAG.runOpsMintKind]: "runOpsId" },
      catalogKeys: CATALOG_KEYS,
      ...SELF_HOSTED,
      graceMsFor: () => 60_000,
    });

    await replaceGlobalFeatureFlags(prisma, {
      requestedFlags: {},
      catalogKeys: CATALOG_KEYS,
      ...SELF_HOSTED,
      graceMsFor: () => 60_000,
    });

    const m = await readFlags(prisma, MINT_KIND_KEYS);
    expect(m[FEATURE_FLAG.runOpsMintKind]).toBeUndefined();
    expect(m[FEATURE_FLAG.runOpsMintKindPrev]).toBeUndefined();
    expect(m[FEATURE_FLAG.runOpsMintKindFlippedAt]).toBeUndefined();
  });

  postgresTest("unlocking does not orphan a stamp from its list", async ({ prisma }) => {
    // With the lock off, a locked key may be swept. The stamps are locked, so this is the case
    // where they could be deleted while the list survives, which would keep serving prevSet.
    await replaceGlobalFeatureFlags(prisma, {
      requestedFlags: { [FEATURE_FLAG.runOpsMintShardSet]: "a,b" },
      catalogKeys: CATALOG_KEYS,
      ...SELF_HOSTED,
      graceMsFor: () => 60_000,
    });

    await replaceGlobalFeatureFlags(prisma, {
      requestedFlags: { [FEATURE_FLAG.runOpsMintShardSet]: "a,b" },
      catalogKeys: CATALOG_KEYS,
      isManagedCloud: false,
      unlockLockedFlags: true,
      graceMsFor: () => 60_000,
    });

    const m = await readFlags(prisma, SET_KEYS);
    expect(m[FEATURE_FLAG.runOpsMintShardSet]).toBe("a,b");
    expect(m[FEATURE_FLAG.runOpsMintShardSetPrev]).toBeDefined();
    expect(m[FEATURE_FLAG.runOpsMintShardSetFlippedAt]).toBeDefined();
  });

  postgresTest("an ordinary flag keeps replace semantics", async ({ prisma }) => {
    await makeSetMultipleFlags(prisma)({ [FEATURE_FLAG.mollifierEnabled]: true });

    await replaceGlobalFeatureFlags(prisma, {
      requestedFlags: {},
      catalogKeys: CATALOG_KEYS,
      ...SELF_HOSTED,
      graceMsFor: () => 60_000,
    });

    const m = await readFlags(prisma, [FEATURE_FLAG.mollifierEnabled]);
    expect(m[FEATURE_FLAG.mollifierEnabled]).toBeUndefined();
  });
  // Catches: a switch change through the page written without its stamp.
  postgresTest("a switch change through the page is stamped", async ({ prisma }) => {
    await replaceGlobalFeatureFlags(prisma, {
      requestedFlags: { [FEATURE_FLAG.runResidencyEnabled]: true },
      catalogKeys: [...CATALOG_KEYS, ...SWITCH_KEYS],
      ...SELF_HOSTED,
      graceMsFor: () => 60_000,
    });

    const m = await readFlags(prisma, SWITCH_KEYS);
    expect(m[FEATURE_FLAG.runResidencyEnabled]).toBe(true);
    expect(m[FEATURE_FLAG.runResidencyEnabledPrev]).toBe(false);
    expect(typeof m[FEATURE_FLAG.runResidencyEnabledFlippedAt]).toBe("string");
  });

  // Catches: removing an on switch deleting its stamps, or keeping them without recording on.
  postgresTest(
    "removing an on switch deletes it and leaves a stamp recording on",
    async ({ prisma }) => {
      await makeSetMultipleFlags(prisma)({
        [FEATURE_FLAG.runResidencyEnabled]: true,
        [FEATURE_FLAG.runResidencyEnabledPrev]: false,
        [FEATURE_FLAG.runResidencyEnabledFlippedAt]: SWITCH_STAMPED_AT,
      });

      await replaceGlobalFeatureFlags(prisma, {
        requestedFlags: {},
        catalogKeys: [...CATALOG_KEYS, ...SWITCH_KEYS],
        ...SELF_HOSTED,
        graceMsFor: () => 60_000,
      });

      const m = await readFlags(prisma, SWITCH_KEYS);
      expect(m[FEATURE_FLAG.runResidencyEnabled]).toBeUndefined();
      expect(m[FEATURE_FLAG.runResidencyEnabledPrev]).toBe(true);
      expect(m[FEATURE_FLAG.runResidencyEnabledFlippedAt]).toEqual(expect.any(String));
      expect(m[FEATURE_FLAG.runResidencyEnabledFlippedAt]).not.toBe(SWITCH_STAMPED_AT);
    }
  );

  // Catches: the keep-on group deleting its stamps with the primary.
  postgresTest("removing an off switch leaves both stamp rows unchanged", async ({ prisma }) => {
    await makeSetMultipleFlags(prisma)({
      [FEATURE_FLAG.runResidencyEnabled]: false,
      [FEATURE_FLAG.runResidencyEnabledPrev]: true,
      [FEATURE_FLAG.runResidencyEnabledFlippedAt]: SWITCH_STAMPED_AT,
    });

    await replaceGlobalFeatureFlags(prisma, {
      requestedFlags: {},
      catalogKeys: [...CATALOG_KEYS, ...SWITCH_KEYS],
      ...SELF_HOSTED,
      graceMsFor: () => 60_000,
    });

    expect(await readFlags(prisma, SWITCH_KEYS)).toEqual({
      [FEATURE_FLAG.runResidencyEnabledPrev]: true,
      [FEATURE_FLAG.runResidencyEnabledFlippedAt]: SWITCH_STAMPED_AT,
    });
  });

  // Catches: the switch's keep-on rule leaking into the mint kind, whose stamps go with it.
  postgresTest(
    "an omitted mint kind still loses its trio when the switch is omitted too",
    async ({ prisma }) => {
      await replaceGlobalFeatureFlags(prisma, {
        requestedFlags: {
          [FEATURE_FLAG.runOpsMintKind]: "runOpsId",
          [FEATURE_FLAG.runResidencyEnabled]: true,
        },
        catalogKeys: [...CATALOG_KEYS, ...SWITCH_KEYS],
        ...SELF_HOSTED,
        graceMsFor: () => 60_000,
      });

      await replaceGlobalFeatureFlags(prisma, {
        requestedFlags: {},
        catalogKeys: [...CATALOG_KEYS, ...SWITCH_KEYS],
        ...SELF_HOSTED,
        graceMsFor: () => 60_000,
      });

      expect(await readFlags(prisma, MINT_KIND_KEYS)).toEqual({});
      const m = await readFlags(prisma, SWITCH_KEYS);
      expect(m[FEATURE_FLAG.runResidencyEnabled]).toBeUndefined();
      expect(m[FEATURE_FLAG.runResidencyEnabledPrev]).toBe(true);
    }
  );

  // Catches: an unlocked self-hosted save sweeping the switch's stamps as ordinary locked keys.
  postgresTest("unlocking does not delete the switch's stamp rows", async ({ prisma }) => {
    await makeSetMultipleFlags(prisma)({
      [FEATURE_FLAG.runResidencyEnabled]: false,
      [FEATURE_FLAG.runResidencyEnabledPrev]: true,
      [FEATURE_FLAG.runResidencyEnabledFlippedAt]: SWITCH_STAMPED_AT,
    });

    await replaceGlobalFeatureFlags(prisma, {
      requestedFlags: {},
      catalogKeys: [...CATALOG_KEYS, ...SWITCH_KEYS],
      isManagedCloud: false,
      unlockLockedFlags: true,
      graceMsFor: () => 60_000,
    });

    expect(await readFlags(prisma, SWITCH_KEYS)).toEqual({
      [FEATURE_FLAG.runResidencyEnabledPrev]: true,
      [FEATURE_FLAG.runResidencyEnabledFlippedAt]: SWITCH_STAMPED_AT,
    });
  });
});
