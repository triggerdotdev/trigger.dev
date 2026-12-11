import {
  type ApiKeyCapabilityCatalogue,
  type ApiKeyCapabilityDifference,
} from "@trigger.dev/plugins";
import { Button } from "~/components/primitives/Buttons";
import { Paragraph } from "~/components/primitives/Paragraph";
import { driftSummary } from "~/utils/apiKeyAccess";
import { READS_ALL_ENV_VARS_TEXT } from "./ApiKeyAccessCell";

export function PresetUpdate({
  catalogue,
  presetLabel,
  drift,
  narrowsToBuildEnvVars,
  readsAllEnvVars,
  canEditAccess,
  onUpdate,
}: {
  catalogue: ApiKeyCapabilityCatalogue;
  presetLabel: string;
  drift: ApiKeyCapabilityDifference[];
  narrowsToBuildEnvVars: boolean;
  readsAllEnvVars: boolean;
  canEditAccess: boolean;
  onUpdate: () => void;
}) {
  const canUpdate = drift.length > 0 || narrowsToBuildEnvVars;
  if (!canUpdate && !readsAllEnvVars) return null;

  return (
    <div className="mt-3 flex flex-col items-start gap-2 border-t border-grid-dimmed pt-3">
      {readsAllEnvVars ? (
        <Paragraph variant="extra-small">
          {READS_ALL_ENV_VARS_TEXT} Deploys only need the variables available in builds.
        </Paragraph>
      ) : null}
      {canUpdate ? (
        <>
          <Paragraph variant="extra-small">
            {driftSummary(catalogue, presetLabel, drift, { narrowsToBuildEnvVars })}
          </Paragraph>
          <Button variant="secondary/small" disabled={!canEditAccess} onClick={onUpdate}>
            Update to current preset
          </Button>
        </>
      ) : null}
    </div>
  );
}
