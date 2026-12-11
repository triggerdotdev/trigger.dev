import { Button } from "~/components/primitives/Buttons";
import { Callout } from "~/components/primitives/Callout";
import { DetailSection, DetailSectionHeading } from "~/components/primitives/detail/DetailSections";
import { Paragraph } from "~/components/primitives/Paragraph";
import { TextLink } from "~/components/primitives/TextLink";
import { useEnvironment } from "~/hooks/useEnvironment";
import { useOrganization } from "~/hooks/useOrganizations";
import { useProject } from "~/hooks/useProject";
import { formatNumber } from "~/utils/numberFormatter";
import { v3EnvironmentVariableKeyPath } from "~/utils/pathBuilder";

export function SyncSkippedVariablesCallout({ onView }: { onView: () => void }) {
  return (
    <Callout
      variant="info"
      className="shadow-none"
      cta={
        <Button variant="secondary/small" onClick={onView}>
          View in Activity
        </Button>
      }
    >
      This deploy's sync skipped variables that builds cannot read.
    </Callout>
  );
}

export function SyncSkippedVariablesSection({ names }: { names: string[] }) {
  const organization = useOrganization();
  const project = useProject();
  const environment = useEnvironment();

  return (
    <DetailSection>
      <DetailSectionHeading title="Skipped by sync" count={formatNumber(names.length)} />
      <Paragraph variant="small">
        This deploy's sync did not update these variables, because builds cannot read them. Runs
        still use the values set in this environment.
      </Paragraph>
      <ul className="flex flex-col divide-y divide-grid-bright">
        {names.map((name) => (
          <li key={name} className="py-1.5">
            <TextLink
              to={v3EnvironmentVariableKeyPath(organization, project, environment, name)}
              className="block truncate font-mono text-xs"
            >
              {name}
            </TextLink>
          </li>
        ))}
      </ul>
    </DetailSection>
  );
}
