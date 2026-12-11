import { DialogClose } from "@radix-ui/react-dialog";
import { useFetcher, useParams } from "@remix-run/react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { EnvironmentCombo } from "~/components/environments/EnvironmentLabel";
import { Button } from "~/components/primitives/Buttons";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/primitives/Dialog";
import { FormError } from "~/components/primitives/FormError";
import { RadioGroup, RadioGroupItem } from "~/components/primitives/RadioButton";
import { useSelectedItems } from "~/components/primitives/SelectedItemsProvider";
import {
  availabilityFilterLabels,
  type AvailabilityFilter,
} from "~/v3/environmentVariables/availabilityView";
import {
  AVAILABILITY_CHOICES,
  availabilitySummary,
  bulkAvailabilityPlan,
  changedCount,
  countValues,
} from "~/v3/environmentVariables/bulkAvailability";
import {
  submissionErrors,
  useEnvironmentVariablesActionPath,
  type MaskedEnvironmentVariable,
} from "./EnvironmentVariableControls";
import { selectionId } from "./BatchDelete";
import { hasKeyboardFocus } from "./SelectionBar";

const choiceDescriptions: Record<AvailabilityFilter, string> = {
  runs: "Injected only at run time.",
  builds: "Injected only at build time.",
  "runs-and-builds": "Injected both at run time and build time.",
};

/** Always mounted, so it sees its own change finish. */
export function BatchAvailabilityDialog({
  selected,
  isOpen,
  setIsOpen,
  restoreFocus,
}: {
  selected: MaskedEnvironmentVariable[];
  isOpen: boolean;
  setIsOpen: (open: boolean) => void;
  restoreFocus: () => void;
}) {
  const { deselectAll } = useSelectedItems();
  const [choice, setChoice] = useState<AvailabilityFilter | undefined>();
  const [errors, setErrors] = useState<string[]>([]);
  const fetcher = useFetcher();
  const submittedRef = useRef<{ data: unknown; byKeyboard: boolean } | null>(null);
  const doneRef = useRef<{ byKeyboard: boolean } | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const choicesRef = useRef<HTMLDivElement>(null);
  // Read when the dialog unmounts because the selection emptied: the bar is leaving too.
  const isEmptyRef = useRef(false);
  const actionPath = useEnvironmentVariablesActionPath();
  const { keyParam } = useParams();
  const isLoading = fetcher.state !== "idle";

  useEffect(() => {
    const submitted = submittedRef.current;
    if (fetcher.state !== "idle" || !submitted) {
      return;
    }
    submittedRef.current = null;
    const replyErrors = fetcher.data !== submitted.data ? submissionErrors(fetcher.data) : [];
    if (replyErrors.length > 0) {
      // oxlint-disable-next-line react/set-state-in-effect -- Shows the action's reply once it arrives.
      setErrors(replyErrors);
    } else {
      doneRef.current = { byKeyboard: submitted.byKeyboard };
      setIsOpen(false);
      deselectAll();
    }
  }, [fetcher.state, fetcher.data, deselectAll, setIsOpen]);

  const isEmpty = selected.length === 0;
  useLayoutEffect(() => {
    isEmptyRef.current = isEmpty;
  }, [isEmpty]);
  useEffect(() => {
    if (isEmpty) {
      // oxlint-disable-next-line react/set-state-in-effect -- Follows the selection emptying.
      setIsOpen(false);
    }
  }, [isEmpty, setIsOpen]);

  useEffect(() => {
    if (isOpen) {
      // oxlint-disable-next-line react/set-state-in-effect -- Starts with no choice when it opens.
      setChoice(undefined);
      setErrors([]);
      doneRef.current = null;
    }
  }, [isOpen]);

  if (isEmpty) {
    return null;
  }

  const count = selected.length;
  const showEnvironment = new Set(selected.map((variable) => variable.environment.id)).size > 1;
  const plan = choice ? bulkAvailabilityPlan(selected, choice) : undefined;
  const changed = plan ? changedCount(plan) : 0;
  const summary = choice && plan ? availabilitySummary(plan, choice, "preview") : undefined;

  const submit = (chosen: AvailabilityFilter) => {
    if (submittedRef.current) {
      return;
    }
    const formData = new FormData();
    formData.set("action", "set-values-availability");
    formData.set("availability", chosen);
    if (keyParam) {
      formData.set("panelKey", keyParam);
    }
    selected.forEach((variable, index) => {
      formData.set(`values[${index}].id`, variable.id);
      formData.set(`values[${index}].environmentId`, variable.environment.id);
    });
    setErrors([]);
    submittedRef.current = {
      data: fetcher.data,
      byKeyboard: hasKeyboardFocus(document.activeElement),
    };
    fetcher.submit(formData, { method: "post", action: actionPath });
  };

  return (
    // Stays open while saving, so a refusal is shown.
    <Dialog open={isOpen} onOpenChange={(open) => (open || !isLoading) && setIsOpen(open)}>
      <DialogContent
        className="max-h-[85vh] overflow-y-auto sm:max-w-md"
        onOpenAutoFocus={(event) => {
          openerRef.current =
            document.activeElement instanceof HTMLElement ? document.activeElement : null;
          event.preventDefault();
          choicesRef.current
            ?.querySelector<HTMLElement>('[role="radio"]')
            ?.focus({ preventScroll: true });
        }}
        onCloseAutoFocus={(event) => {
          const done = doneRef.current;
          doneRef.current = null;
          event.preventDefault();
          if (done) {
            if (done.byKeyboard) {
              restoreFocus();
            }
          } else if (!isEmptyRef.current && openerRef.current?.isConnected) {
            openerRef.current.focus();
          } else {
            restoreFocus();
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>
            Change where {countValues(count)} {count === 1 ? "is" : "are"} available
          </DialogTitle>
        </DialogHeader>
        <div className="mb-2 mt-4 flex flex-col gap-3">
          {/* About eight rows, then it scrolls. */}
          <ul
            aria-label="Selected environment variables"
            // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Safari only scrolls it from the keyboard when it is focusable.
            tabIndex={0}
            className="max-h-60 divide-y divide-grid-dimmed overflow-y-auto rounded border border-grid-bright scrollbar-thin scrollbar-track-transparent scrollbar-thumb-surface-control"
          >
            {selected.map((variable) => (
              <li
                key={selectionId(variable)}
                className="flex h-[30px] items-center justify-between gap-3 px-2"
              >
                <span title={variable.key} className="truncate font-mono text-xs text-text-bright">
                  {variable.key}
                </span>
                {showEnvironment && (
                  <EnvironmentCombo
                    environment={variable.environment}
                    className="max-w-[50%] shrink-0 text-xs"
                  />
                )}
              </li>
            ))}
          </ul>
          <RadioGroup
            ref={choicesRef}
            name="availability"
            aria-label="Available in"
            className="flex flex-col gap-2"
            value={choice ?? ""}
            onValueChange={(value) => setChoice(value as AvailabilityFilter)}
          >
            {AVAILABILITY_CHOICES.map((option) => (
              <RadioGroupItem
                key={option}
                id={`batch-availability-${option}`}
                value={option}
                variant="description"
                label={availabilityFilterLabels[option]}
                description={choiceDescriptions[option]}
              />
            ))}
          </RadioGroup>
          {summary && (
            <ul className="flex flex-col gap-1 text-sm text-text-dimmed">
              {summary.changes.map((sentence) => (
                <li key={sentence} className={changed > 0 ? "text-text-bright" : undefined}>
                  {sentence}
                </li>
              ))}
              {summary.others.map((sentence) => (
                <li key={sentence}>{sentence}</li>
              ))}
            </ul>
          )}
          {errors.length > 0 && <FormError>{errors.join(" ")}</FormError>}
        </div>
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="secondary/medium" disabled={isLoading}>
              Cancel
            </Button>
          </DialogClose>
          <Button
            type="button"
            variant="primary/medium"
            disabled={changed === 0 || isLoading}
            onClick={() => choice && submit(choice)}
          >
            {isLoading ? "Saving…" : changed > 0 ? `Change ${countValues(changed)}` : "Change"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
