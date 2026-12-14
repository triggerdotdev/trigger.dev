import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  stampBooleanFlagGroups,
  storeFlagChangeRefusal,
  withoutBooleanFlagStamps,
} from "~/v3/runOpsMigration/mintFlipGrace";
import { createCheckpointStoreEnabledResolver } from "~/v3/utils/checkpointStoreEnabled.server";
import {
  createOrganizationFlagsReader,
  isOrganizationFlagsGraceTooShort,
} from "~/v3/utils/organizationFlags.server";
import {
  createWaitpointStoreEnabledResolver,
  createWaitpointStoreMayHaveMarkedRunsResolver,
} from "~/v3/utils/waitpointStoreEnabled.server";

const TTL_MS = 5_000;
const GRACE_MS = 90_000;

/** An organization table in memory that counts lookups; `fail` makes the next lookups reject. */
function fakeOrganizations(initial: Record<string, unknown> = {}) {
  const rows = new Map<string, unknown>(Object.entries(initial));
  const state = { lookups: 0, fail: false, delayMs: 0 };
  const prisma = {
    organization: {
      findFirst: async (args: { where: { id: string } }) => {
        state.lookups++;
        if (state.delayMs) await new Promise((resolve) => setTimeout(resolve, state.delayMs));
        if (state.fail) throw new Error("replica unavailable");
        return rows.has(args.where.id) ? { featureFlags: rows.get(args.where.id) } : null;
      },
    },
  };
  return { rows, state, prisma: prisma as never };
}

describe("organization flags reader", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test("one lookup per organization per TTL", async () => {
    const db = fakeOrganizations({ org: { waitpointStoreEnabled: true } });
    const read = createOrganizationFlagsReader({
      prisma: db.prisma,
      ttlMs: TTL_MS,
      maxEntries: 10,
    });

    for (let i = 0; i < 100; i++) {
      expect(await read("org")).toEqual({ waitpointStoreEnabled: true });
    }
    expect(db.state.lookups).toBe(1);

    vi.advanceTimersByTime(TTL_MS);
    await read("org");
    expect(db.state.lookups).toBe(2);
  });

  test("concurrent calls share one lookup", async () => {
    const db = fakeOrganizations({ org: {} });
    db.state.delayMs = 50;
    const read = createOrganizationFlagsReader({
      prisma: db.prisma,
      ttlMs: TTL_MS,
      maxEntries: 10,
    });
    const reads = Promise.all(Array.from({ length: 20 }, () => read("org")));
    await vi.advanceTimersByTimeAsync(50);
    expect(await reads).toHaveLength(20);
    expect(db.state.lookups).toBe(1);
  });

  test("a failed lookup is not cached", async () => {
    const db = fakeOrganizations({ org: { waitpointStoreEnabled: true } });
    const read = createOrganizationFlagsReader({
      prisma: db.prisma,
      ttlMs: TTL_MS,
      maxEntries: 10,
    });
    db.state.fail = true;
    await expect(read("org")).rejects.toThrow("replica unavailable");
    db.state.fail = false;
    expect(await read("org")).toEqual({ waitpointStoreEnabled: true });
    expect(db.state.lookups).toBe(2);
  });

  test("a TTL of 0 reads every time", async () => {
    const db = fakeOrganizations({ org: {} });
    const read = createOrganizationFlagsReader({ prisma: db.prisma, ttlMs: 0, maxEntries: 10 });
    for (let i = 0; i < 100; i++) await read("org");
    expect(db.state.lookups).toBe(100);
  });

  test("holds at most maxEntries organizations, oldest out first", async () => {
    const db = fakeOrganizations({ a: {}, b: {}, c: {} });
    const read = createOrganizationFlagsReader({ prisma: db.prisma, ttlMs: TTL_MS, maxEntries: 2 });
    await read("a");
    await read("b");
    await read("c");
    expect(db.state.lookups).toBe(3);
    await read("b");
    await read("c");
    expect(db.state.lookups).toBe(3);
    await read("a");
    expect(db.state.lookups).toBe(4);
  });

  test("an organization that doesn't exist reads as no flags", async () => {
    const db = fakeOrganizations();
    const read = createOrganizationFlagsReader({ prisma: db.prisma, ttlMs: TTL_MS, maxEntries: 2 });
    expect(await read("missing")).toBeNull();
  });
});

// Two processes, each with its own cache, must never disagree about a store flag after a change:
// the one that cached the old row and the one that reads the new row fresh.
describe.each([
  ["waitpointStoreEnabled", createWaitpointStoreEnabledResolver],
  ["checkpointStoreEnabled", createCheckpointStoreEnabledResolver],
] as const)("%s across processes during a change", (key, createResolver) => {
  beforeEach(() => vi.useFakeTimers({ now: new Date("2026-12-02T12:00:00.000Z") }));
  afterEach(() => vi.useRealTimers());

  // Both processes read `global` as the global flags; `save` is what an admin route writes.
  async function transition(
    from: Record<string, unknown>,
    global: Record<string, unknown>,
    save: (stored: Record<string, unknown>, nowMs: number) => Record<string, unknown>,
    before: boolean,
    after: boolean
  ) {
    const db = fakeOrganizations({ org: from });
    const process = () =>
      createResolver(
        () => global,
        createOrganizationFlagsReader({ prisma: db.prisma, ttlMs: TTL_MS, maxEntries: 10 }),
        GRACE_MS
      );
    const a = process();
    const b = process();
    expect(await a("org")).toBe(before);

    const flippedAt = Date.now();
    db.rows.set("org", save(from, flippedAt));

    for (let t = 0; t < GRACE_MS + 2 * TTL_MS; t += 1_000) {
      vi.setSystemTime(flippedAt + t);
      const expected = t < GRACE_MS ? before : after;
      expect([await a("org"), await b("org")], `${t} ms after the change`).toEqual([
        expected,
        expected,
      ]);
    }
  }

  // What both admin routes write when they set the flag: the stored flags plus the change and its stamp.
  const set =
    (to: boolean, global: Record<string, unknown> = {}) =>
    (stored: Record<string, unknown>, nowMs: number) => ({
      ...withoutBooleanFlagStamps(stored),
      ...stampBooleanFlagGroups(stored, global, { [key]: to }, nowMs, () => GRACE_MS, {
        replace: false,
      }),
    });

  // What the v2 route writes when the override is removed: the replace save without the key.
  const unset =
    (global: Record<string, unknown>) => (stored: Record<string, unknown>, nowMs: number) =>
      stampBooleanFlagGroups(stored, global, {}, nowMs, () => GRACE_MS, { replace: true });

  const change = (from: Record<string, unknown>, to: boolean) =>
    transition(from, {}, set(to), !to, to);

  test("activation: off everywhere until the grace ends, then on everywhere", async () => {
    await change({}, true);
    await change({ [key]: false }, true);
  });

  test("disable: on everywhere until the grace ends, then off everywhere", async () => {
    await change({ [key]: true }, false);
  });

  test("an activation cancelled inside its grace stays off everywhere", async () => {
    const pending = set(true)({}, Date.now());
    vi.advanceTimersByTime(10_000);
    await transition(pending, {}, set(false), false, false);
  });

  // A cancel late in the grace restamps, but a process holding the old copy still switches at the
  // old deadline, so the two would disagree. The writers refuse it until the grace ends.
  test("a cancel late in the grace is refused until the grace ends", () => {
    const pending = set(true)({}, Date.now());
    const refusalAt = (nowMs: number) =>
      storeFlagChangeRefusal(pending, set(false)(pending, nowMs), {}, nowMs, () => GRACE_MS);

    vi.advanceTimersByTime(GRACE_MS - 3_000);
    expect(refusalAt(Date.now())?.changeableAt.getTime()).toBe(Date.now() + 3_000);

    vi.advanceTimersByTime(3_000);
    expect(refusalAt(Date.now())).toBeUndefined();
  });

  test("unsetting an override the global value differs from switches everywhere after the grace", async () => {
    await transition({ [key]: false }, { [key]: true }, unset({ [key]: true }), false, true);
    await transition({ [key]: true }, { [key]: false }, unset({ [key]: false }), true, false);
  });
});

describe("grace boot check", () => {
  test("the grace must exceed the cache TTL plus the global flags reload interval", () => {
    const check = (graceMs: number) =>
      isOrganizationFlagsGraceTooShort({
        graceMs,
        cacheTtlMs: 5_000,
        globalFlagsReloadIntervalMs: 5_000,
      });
    expect(check(90_000)).toBe(false);
    expect(check(15_000)).toBe(false);
    expect(check(10_001)).toBe(false);
    expect(check(10_000)).toBe(true);
    expect(check(0)).toBe(true);
  });
});

describe("waitpoint store marked-run gate", () => {
  function gate(orgFlags: Record<string, unknown>, globalFlags: Record<string, unknown> = {}) {
    const db = fakeOrganizations(orgFlags);
    const read = createOrganizationFlagsReader({
      prisma: db.prisma,
      ttlMs: TTL_MS,
      maxEntries: 10,
    });
    return {
      db,
      enabled: createWaitpointStoreEnabledResolver(() => globalFlags, read, GRACE_MS),
      mayHaveMarkedRuns: createWaitpointStoreMayHaveMarkedRunsResolver(() => globalFlags, read),
    };
  }

  test("an org with no waitpoint store flag anywhere can hold no marked run", async () => {
    const { mayHaveMarkedRuns } = gate({ org: { someOtherFlag: true } });
    expect(await mayHaveMarkedRuns("org")).toBe(false);
  });

  test.each([
    ["an explicit off override", { waitpointStoreEnabled: false }],
    ["an on override", { waitpointStoreEnabled: true }],
    [
      "stamps left after its override was removed",
      {
        waitpointStoreEnabledPrev: false,
        waitpointStoreEnabledFlippedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
  ])("an org with %s may hold marked runs", async (_, flags) => {
    const { mayHaveMarkedRuns } = gate({ org: flags });
    expect(await mayHaveMarkedRuns("org")).toBe(true);
  });

  test("any global waitpoint store flag makes every org conservative", async () => {
    const { mayHaveMarkedRuns } = gate({ org: {} }, { waitpointStoreEnabled: false });
    expect(await mayHaveMarkedRuns("org")).toBe(true);
  });

  test("global flags not loaded yet make every org conservative", async () => {
    const db = fakeOrganizations({ org: {} });
    const read = createOrganizationFlagsReader({
      prisma: db.prisma,
      ttlMs: TTL_MS,
      maxEntries: 10,
    });
    const mayHaveMarkedRuns = createWaitpointStoreMayHaveMarkedRunsResolver(() => undefined, read);
    expect(await mayHaveMarkedRuns("org")).toBe(true);
  });

  test("shares the enabled resolver's cached flags read", async () => {
    const { db, enabled, mayHaveMarkedRuns } = gate({ org: {} });
    await enabled("org");
    await mayHaveMarkedRuns("org");
    expect(db.state.lookups).toBe(1);
  });
});
