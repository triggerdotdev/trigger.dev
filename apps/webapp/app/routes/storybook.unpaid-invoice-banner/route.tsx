import { Header2 } from "~/components/primitives/Headers";
import { UnpaidInvoiceBannerBar } from "~/components/billing/OrgBanner";
import type { UnpaidInvoice } from "~/utils/unpaidInvoices";
import { ComponentNames } from "../storybook/StoryKit";

const failed: UnpaidInvoice = {
  id: "in_1",
  amountDue: 1000,
  currency: "usd",
  failedAt: "2026-12-01T00:07:00.000Z",
  mayDowngradeOrg: true,
};

const stories = [
  { title: "One failed payment, billing admin", invoices: [failed], canManageBilling: true },
  { title: "One failed payment, member", invoices: [failed], canManageBilling: false },
  {
    title: "Two failed payments",
    invoices: [failed, { ...failed, id: "in_2", amountDue: 2714 }],
    canManageBilling: true,
  },
];

export default function Story() {
  return (
    <div className="flex flex-col gap-y-4 p-4">
      <ComponentNames names={["OrgBanner.tsx"]} />
      {stories.map(({ title, invoices, canManageBilling }) => (
        <div key={title} className="flex flex-col gap-y-2">
          <Header2>{title}</Header2>
          <UnpaidInvoiceBannerBar
            invoices={invoices}
            organizationTitle="Acme"
            billingPath="/orgs/acme/settings/billing"
            canManageBilling={canManageBilling}
          />
        </div>
      ))}
    </div>
  );
}
