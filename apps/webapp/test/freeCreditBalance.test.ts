import type { BillingCreditBalance } from "@trigger.dev/billing";
import { describe, expect, it, vi } from "vitest";
import {
  createCreditBalanceReader,
  freeUsageFromBalance,
  type CreditBalanceReaderDependencies,
} from "~/services/freeCreditBalance";

const balance = (granted: number, remaining: number): BillingCreditBalance => ({
  organizationId: "org_1",
  fetchedAt: "2026-12-09T10:00:00.000Z",
  granted,
  remaining,
});

// Mirrors @unkey/cache: a refresh that resolves is written back, one that rejects leaves the entry.
function sharedCache(initial?: BillingCreditBalance): {
  swr: CreditBalanceReaderDependencies["swr"];
  value: () => BillingCreditBalance | undefined;
} {
  let cached = initial;
  return {
    swr: async (_organizationId, load) => {
      const loaded = await load().catch(() => undefined);
      if (loaded) cached = loaded;
      return cached;
    },
    value: () => cached,
  };
}

describe("createCreditBalanceReader", () => {
  it("reads upstream once per window however many callers revalidate", async () => {
    const cache = sharedCache();
    const claims = new Set<string>();
    const read = vi.fn(async () => balance(2500, 1500));
    const reader = createCreditBalanceReader({
      swr: cache.swr,
      claimRefresh: async (organizationId) => {
        if (claims.has(organizationId)) return false;
        claims.add(organizationId);
        return true;
      },
      read,
    });

    await Promise.all(Array.from({ length: 20 }, () => reader("org_1")));

    expect(read).toHaveBeenCalledTimes(1);
    expect(await reader("org_1")).toEqual(balance(2500, 1500));
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("keeps the stored balance when another instance holds the refresh", async () => {
    const cache = sharedCache(balance(500, 100));
    const read = vi.fn();
    const reader = createCreditBalanceReader({
      swr: cache.swr,
      claimRefresh: async () => false,
      read,
    });

    expect(await reader("org_1")).toEqual(balance(500, 100));
    expect(cache.value()).toEqual(balance(500, 100));
    expect(read).not.toHaveBeenCalled();
  });

  it("keeps the stored balance when the read fails", async () => {
    const cache = sharedCache(balance(500, 100));
    const reader = createCreditBalanceReader({
      swr: cache.swr,
      claimRefresh: async () => true,
      read: async () => undefined,
    });

    expect(await reader("org_1")).toEqual(balance(500, 100));
    expect(cache.value()).toEqual(balance(500, 100));
  });
});

describe("freeUsageFromBalance", () => {
  const open = { runAccessDenied: false, runsDisabled: false };

  it("measures usage against the allowance plus extra credit", () => {
    expect(freeUsageFromBalance(balance(2500, 1500), open)).toEqual({
      usagePercentage: 0.4,
      hasExceededFreeTier: false,
    });
  });

  it("shows 100% but no run-stop banner while the freeze is still pending", () => {
    expect(freeUsageFromBalance(balance(2500, 0), open)).toEqual({
      usagePercentage: 1,
      hasExceededFreeTier: false,
    });
  });

  it("shows the run-stop banner once the freeze has switched runs off", () => {
    expect(freeUsageFromBalance(balance(2500, 0), { ...open, runsDisabled: true })).toEqual({
      usagePercentage: 1,
      hasExceededFreeTier: true,
    });
  });

  it("ignores runs switched off for another reason while credit is left", () => {
    expect(
      freeUsageFromBalance(balance(2500, 1500), { ...open, runsDisabled: true })
    ).toMatchObject({ hasExceededFreeTier: false });
  });

  it("shows it while the OpenMeter cap denies runs, even with extra credit left", () => {
    expect(
      freeUsageFromBalance(balance(2500, 1500), { ...open, runAccessDenied: true })
    ).toMatchObject({ usagePercentage: 0.4, hasExceededFreeTier: true });
  });

  it("falls back when there is no balance or nothing was granted", () => {
    expect(freeUsageFromBalance(undefined, open)).toBeUndefined();
    expect(freeUsageFromBalance(balance(0, 0), open)).toBeUndefined();
  });
});
