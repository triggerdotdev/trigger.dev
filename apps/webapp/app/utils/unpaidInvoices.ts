import { z } from "zod";

export const UnpaidInvoicesResultSchema = z.object({
  invoices: z.array(
    z.object({
      id: z.string(),
      amountDue: z.number(),
      currency: z.string(),
      failedAt: z.string(),
      mayDowngradeOrg: z.boolean().default(false),
    })
  ),
});

export type UnpaidInvoice = z.infer<typeof UnpaidInvoicesResultSchema>["invoices"][number];

// shortcut: sums in the first invoice's currency; an org is billed in one currency today.
function totalDue(invoices: UnpaidInvoice[]): string {
  const currency = invoices[0].currency;
  const minorUnits = invoices
    .filter((invoice) => invoice.currency === currency)
    .reduce((sum, invoice) => sum + invoice.amountDue, 0);
  const format = new Intl.NumberFormat("en-US", { style: "currency", currency });
  // Stripe amounts are in the currency's smallest unit: cents for USD, whole yen for JPY.
  return format.format(minorUnits / 10 ** (format.resolvedOptions().maximumFractionDigits ?? 2));
}

/** Close to Stripe's own "payment was unsuccessful" email, so customers recognise it. */
export function unpaidInvoiceHeadline(invoices: UnpaidInvoice[]): string {
  const amount = totalDue(invoices);
  return invoices.length === 1
    ? `${amount} payment to Trigger.dev was unsuccessful.`
    : `${invoices.length} payments to Trigger.dev, ${amount} in total, were unsuccessful.`;
}

export function unpaidInvoiceConsequence(
  invoices: UnpaidInvoice[],
  organizationTitle: string
): string {
  if (!invoices.some((invoice) => invoice.mayDowngradeOrg)) {
    return "Update your payment method to avoid any disruption.";
  }
  return `Update your payment method to avoid any disruption, or ${organizationTitle} may be downgraded to the Free plan.`;
}
