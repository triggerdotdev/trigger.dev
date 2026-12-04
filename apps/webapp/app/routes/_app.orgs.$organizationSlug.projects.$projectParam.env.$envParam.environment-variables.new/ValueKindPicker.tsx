import { RadioGroup, RadioGroupItem } from "~/components/primitives/RadioButton";
import { cn } from "~/utils/cn";
import { type ValueKind } from "~/v3/environmentVariables/valueKind";

export function ValueKindPicker({
  value,
  onChange,
  proxyEnabled,
  hasSeveralRows,
}: {
  value: ValueKind;
  onChange: (value: ValueKind) => void;
  proxyEnabled: boolean;
  hasSeveralRows: boolean;
}) {
  const joined = value === "proxy";
  return (
    <RadioGroup
      aria-labelledby="value-kind-label"
      aria-describedby={
        proxyEnabled && !joined && hasSeveralRows
          ? "value-kind-hint proxy-unavailable"
          : "value-kind-hint"
      }
      orientation="horizontal"
      className="flex w-fit items-center gap-1.5"
      value={value}
      onValueChange={(value) => onChange(value as ValueKind)}
    >
      <RadioGroupItem
        id="value-kind-readable"
        value="readable"
        label="Readable"
        variant="button/small"
      />
      <div
        className={cn(
          "flex gap-1.5 rounded-md",
          joined && "bg-surface-selected shadow-xs ring-1 ring-inset ring-border-selected"
        )}
      >
        <RadioGroupItem
          id="value-kind-secret"
          value="secret"
          label="Secret"
          variant="button/small"
          className={cn(joined && "border-transparent bg-transparent shadow-none")}
        />
        {proxyEnabled && (
          <RadioGroupItem
            id="value-kind-proxy"
            value="proxy"
            label="Proxy"
            variant="button/small"
            className={cn(
              joined &&
                "shadow-none data-[state=checked]:border-transparent data-[state=checked]:bg-transparent"
            )}
            disabled={hasSeveralRows}
          />
        )}
      </div>
    </RadioGroup>
  );
}
