import { CreditCardIcon } from "@heroicons/react/20/solid";
import { freeCardStepPath } from "~/components/billing/freeCardStepPath";
import { LinkButton } from "~/components/primitives/Buttons";
import { InfoPanel } from "~/components/primitives/InfoPanel";
import { useCanManageBilling } from "~/hooks/useOrganizations";
import { type OrgForPath } from "~/utils/pathBuilder";

export function IntegrationsCardRequired({ organization }: { organization: OrgForPath }) {
  const canManageBilling = useCanManageBilling();

  return (
    <InfoPanel
      title="Verify a card to connect GitHub and Vercel"
      icon={CreditCardIcon}
      iconClassName="text-indigo-500"
      variant="upgrade"
      panelClassName="max-w-full"
      accessory={
        canManageBilling ? (
          <LinkButton variant="primary/small" to={freeCardStepPath(organization, "billing")}>
            Verify card
          </LinkButton>
        ) : undefined
      }
    >
      {`Your organization needs a card on file before it can connect a GitHub repository or a Vercel project. It’s a verification check only, so you won’t be charged.${
        canManageBilling ? "" : " Ask an organization admin to add one."
      }`}
    </InfoPanel>
  );
}
