import type { BillingCreditBalance } from "@trigger.dev/billing";

/** Matches the refresh lock's expiry, so an org's balance is read at most once per window. */
export const CREDIT_BALANCE_REFRESH_SECONDS = 60;

export type CreditBalanceReaderDependencies = {
  /** Serves the cached value, running `load` when it is missing or past its fresh window. */
  swr(
    organizationId: string,
    load: () => Promise<BillingCreditBalance>
  ): Promise<BillingCreditBalance | undefined>;
  /** True for the one caller per window that may read upstream; everyone else keeps the cached value. */
  claimRefresh(organizationId: string): Promise<boolean>;
  read(organizationId: string): Promise<BillingCreditBalance | undefined>;
};

// The loader throws instead of returning nothing: the cache writes whatever a refresh returns, so an
// empty result would wipe the balance another instance just stored.
export function createCreditBalanceReader(deps: CreditBalanceReaderDependencies) {
  return (organizationId: string) =>
    deps.swr(organizationId, async () => {
      if (!(await deps.claimRefresh(organizationId))) throw new Error("Refresh held elsewhere");
      const balance = await deps.read(organizationId);
      if (!balance) throw new Error("Credit balance unavailable");
      return balance;
    });
}

export type FreeCapState = {
  /** Billing refuses new runs: the OpenMeter cap. */
  runAccessDenied: boolean;
  /** The org's runs are switched off, as the Metronome freeze does once the credit is gone. */
  runsDisabled: boolean;
};

/**
 * The meter measures Metronome's credit (allowance plus extra credit). The "runs stopped" banner
 * shows only once a cap actually stops runs, not when the credit merely reads zero.
 */
export function freeUsageFromBalance(balance: BillingCreditBalance | undefined, cap: FreeCapState) {
  if (!balance || balance.granted <= 0) return undefined;
  return {
    usagePercentage: (balance.granted - balance.remaining) / balance.granted,
    hasExceededFreeTier: cap.runAccessDenied || (balance.remaining <= 0 && cap.runsDisabled),
  };
}
