import { describe, expect, it } from "vitest";
import { OrgBannerKind, selectOrgBanner } from "~/components/billing/selectOrgBanner";
import {
  type UnpaidInvoice,
  unpaidInvoiceConsequence,
  unpaidInvoiceHeadline,
} from "~/utils/unpaidInvoices";

const failed: UnpaidInvoice = {
  id: "in_1",
  amountDue: 1000,
  currency: "usd",
  failedAt: "2026-12-01T00:00:00.000Z",
  mayDowngradeOrg: false,
};

describe("unpaid invoice banner", () => {
  it("outranks a rejected billing limit", () => {
    expect(
      selectOrgBanner({
        hasUnpaidInvoice: true,
        billingLimit: {
          isConfigured: true,
          mode: "plan",
          cancelInProgressRuns: false,
          limitState: { status: "rejected", hitAt: "t", graceEndsAt: "t" },
          effectiveAmountCents: 1000,
          gracePeriodMs: 86_400_000,
        },
      })
    ).toBe(OrgBannerKind.UnpaidInvoice);
  });

  it("names the amount, as Stripe's email does", () => {
    expect(unpaidInvoiceHeadline([failed])).toBe("$10.00 payment to Trigger.dev was unsuccessful.");
  });

  it("totals several unpaid invoices", () => {
    expect(unpaidInvoiceHeadline([failed, { ...failed, id: "in_2", amountDue: 2714 }])).toBe(
      "2 payments to Trigger.dev, $37.14 in total, were unsuccessful."
    );
  });

  it("reads zero-decimal currencies in whole units", () => {
    expect(unpaidInvoiceHeadline([{ ...failed, amountDue: 1500, currency: "jpy" }])).toBe(
      "¥1,500 payment to Trigger.dev was unsuccessful."
    );
  });

  it("warns of a downgrade only when the org's plan can be downgraded", () => {
    expect(unpaidInvoiceConsequence([failed], "Acme")).toBe(
      "Update your payment method to avoid any disruption."
    );
    expect(unpaidInvoiceConsequence([{ ...failed, mayDowngradeOrg: true }], "Acme")).toBe(
      "Update your payment method to avoid any disruption, or Acme may be downgraded to the Free plan."
    );
  });
});
