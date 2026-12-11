import { CheckboxWithLabel } from "~/components/primitives/Checkbox";
import { FormError } from "~/components/primitives/FormError";
import { Hint } from "~/components/primitives/Hint";
import { InputGroup } from "~/components/primitives/InputGroup";
import { Label } from "~/components/primitives/Label";
import type { EnvironmentVariableAvailability } from "~/v3/environmentVariables/availability";
import {
  AVAILABLE_NOWHERE_MESSAGE,
  DEVELOPMENT_BUILDS_ONLY_MESSAGE,
  RUNS_ONLY,
  VAULT_RUNS_ONLY_MESSAGE,
} from "~/v3/environmentVariables/dashboardAvailability";

function hint(
  availability: EnvironmentVariableAvailability,
  vault: boolean,
  development: "only" | "included" | undefined
): { text: string; warning?: boolean } | undefined {
  if (vault) return { text: VAULT_RUNS_ONLY_MESSAGE };
  if (!availability.runs && development) {
    return { text: DEVELOPMENT_BUILDS_ONLY_MESSAGE, warning: true };
  }
  if (!availability.runs && !availability.builds) {
    return { text: AVAILABLE_NOWHERE_MESSAGE, warning: true };
  }
  return undefined;
}

/**
 * Hidden inputs post what is shown, so a disabled box still sends its state. With `vault` the
 * setting is fixed at runs only and nothing is posted.
 */
export function AvailabilityField({
  availability,
  onChange,
  touched,
  vault = false,
  development,
  errorId,
  errors,
}: {
  availability: EnvironmentVariableAvailability;
  onChange: (change: Partial<EnvironmentVariableAvailability>) => void;
  touched: boolean;
  vault?: boolean;
  /** Development among the targets, or the only one: it has no builds. */
  development?: "only" | "included";
  errorId?: string;
  errors?: string[];
}) {
  const fixed = vault || development === "only";
  const shown = fixed ? RUNS_ONLY : availability;
  const shownHint = hint(shown, vault, development);
  return (
    <InputGroup fullWidth>
      <Label>Available in</Label>
      {!vault && (
        <>
          <input type="hidden" name="availableInRuns" value={String(shown.runs)} />
          <input type="hidden" name="availableInBuilds" value={String(shown.builds)} />
          {touched && <input type="hidden" name="availabilityTouched" value="true" />}
        </>
      )}
      <div className="flex items-center gap-2">
        <CheckboxWithLabel
          label={<span className="text-sm">Runs</span>}
          variant="button"
          defaultChecked={shown.runs}
          disabled={fixed}
          // Also called on mount and when the shown state changes: only a different value is a click.
          onChange={(runs) => runs !== shown.runs && onChange({ runs })}
        />
        <CheckboxWithLabel
          label={<span className="text-sm">Builds</span>}
          variant="button"
          defaultChecked={shown.builds}
          disabled={fixed}
          onChange={(builds) => builds !== shown.builds && onChange({ builds })}
        />
      </div>
      {shownHint && (
        <Hint className={shownHint.warning ? "text-warning" : undefined}>{shownHint.text}</Hint>
      )}
      <FormError id={errorId}>{errors}</FormError>
    </InputGroup>
  );
}
