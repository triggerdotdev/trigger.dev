import { DialogClose } from "@radix-ui/react-dialog";
import { type ApiKeyCapabilityCatalogue } from "@trigger.dev/plugins";
import { type ApiKeyAccessPreset, summarizeCapabilities } from "~/utils/apiKeyAccess";
import { useEffect, useState } from "react";
import { useTypedFetcher } from "remix-typedjson";
import type { EnvironmentCombo } from "~/components/environments/EnvironmentLabel";
import { ExpiryDatePicker, type ExpiryPreset } from "~/components/ExpiryDatePicker";
import { Button } from "~/components/primitives/Buttons";
import { Dialog, DialogContent } from "~/components/primitives/Dialog";
import { Hint } from "~/components/primitives/Hint";
import { Input } from "~/components/primitives/Input";
import { InputGroup } from "~/components/primitives/InputGroup";
import { Badge } from "~/components/primitives/Badge";
import { Label } from "~/components/primitives/Label";
import { TruncatedText } from "~/components/primitives/TruncatedText";
import {
  apiKeyExpiryDay,
  apiKeyExpiryEndDay,
  apiKeyExpiryTimestamp,
  DEFAULT_API_KEY_EXPIRY_DAYS,
  isApiKeyExpiryDayExpired,
} from "~/utils/apiKeyExpiry";
import { cn } from "~/utils/cn";
import { TaskScope } from "./ApiKeyAccessCell";
import { ApiKeyAccessFields, ApiKeyAccessInputs, ApiKeyAccessPane } from "./ApiKeyAccessPicker";
import { ApiKeyAllowedIps, ApiKeyIpRangesField } from "./ApiKeyIpRanges";
import { ApiKeyNoteInput } from "./ApiKeyNote";
import {
  DefaultBadge,
  NewApiKeyCreated,
  NewApiKeyDialogHeader,
  NewApiKeySummaryRow,
  useCopyBeforeClose,
} from "./DuplicateApiKey";
import { isApiKeyNoteTooLong } from "~/utils/apiKeyNote";
import type { action, ApiKeyActionData } from "./route";
import { type ApiKeyAccessState, defaultApiKeyPresetId, useApiKeyAccess } from "./useApiKeyAccess";

const DEFAULT_EXPIRATION = "90-days";

/** The form's values as submitted, for the created key's summary. */
type SubmittedKey = {
  name: string;
  note: string;
  expiration: string;
  expiryDate: Date | undefined;
  ipRanges: string[];
  access: SubmittedAccess;
};

const API_KEY_EXPIRY_PRESETS: ExpiryPreset[] = [
  { value: "30-days", label: "In 30 days", days: 30 },
  { value: "90-days", label: "In 90 days", days: 90 },
  { value: "1-year", label: "In 1 year", days: 365 },
];

type NewApiKeyDialogProps = {
  availableTasks: string[];
  presets: ApiKeyAccessPreset[] | null;
  capabilityCatalogue: ApiKeyCapabilityCatalogue | null;
  isRbacPluginAvailable: boolean;
  canManagePresets: boolean;
  allowPrivateIpRanges: boolean;
  environment: React.ComponentProps<typeof EnvironmentCombo>["environment"];
  children?: (openDialog: () => void) => React.ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

export function NewApiKeyDialog({
  children,
  open,
  onOpenChange,
  availableTasks,
  presets,
  capabilityCatalogue,
  isRbacPluginAvailable,
  canManagePresets,
  allowPrivateIpRanges,
  environment,
}: NewApiKeyDialogProps) {
  const fetcher = useTypedFetcher<typeof action>();
  const actionData = fetcher.data as ApiKeyActionData | undefined;
  const [showError, setShowError] = useState(false);
  const [name, setName] = useState("");
  const [note, setNote] = useState("");
  const [expiration, setExpiration] = useState(DEFAULT_EXPIRATION);
  const [expiryDate, setExpiryDate] = useState<Date | undefined>(() =>
    apiKeyExpiryDay(new Date(), DEFAULT_API_KEY_EXPIRY_DAYS)
  );
  const [expiryError, setExpiryError] = useState(false);
  const expiresAt = expiryDate ? apiKeyExpiryTimestamp(expiryDate) : undefined;
  const access = useApiKeyAccess({
    presets,
    catalogue: capabilityCatalogue,
    isRbacPluginAvailable,
    canManagePresets,
  });
  const [ipRanges, setIpRanges] = useState<string[]>([]);
  const [ipRangesDraftInvalid, setIpRangesDraftInvalid] = useState(false);
  const [createdApiKey, setCreatedApiKey] = useState<string>();
  const check = useCopyBeforeClose(createdApiKey);
  // The form stays editable while Create is pending, so the summary shows what was submitted.
  const [submitted, setSubmitted] = useState<SubmittedKey>();

  useEffect(() => {
    if (fetcher.state !== "idle") {
      return;
    }

    if (actionData?.ok && actionData.action === "create") {
      // oxlint-disable-next-line react/set-state-in-effect -- This effect intentionally synchronizes route state after an external or lifecycle change.
      setCreatedApiKey(actionData.apiKey);
    } else if (actionData && !actionData.ok) {
      setShowError(true);
    }
  }, [actionData, fetcher.state]);

  function handleOpenChange(nextOpen: boolean) {
    if (!nextOpen && !check.canClose()) return;
    onOpenChange(nextOpen);
    if (nextOpen) {
      setName("");
      setNote("");
      setExpiration(DEFAULT_EXPIRATION);
      setExpiryDate(apiKeyExpiryDay(new Date(), DEFAULT_API_KEY_EXPIRY_DAYS));
      setExpiryError(false);
      access.reset();
      setIpRanges([]);
      setCreatedApiKey(undefined);
      setShowError(false);
    }
  }

  const {
    showAccessControls,
    selectedTasks,
    needsSelectedTask,
    deletedPresetNote,
    canSubmitAccess,
  } = access;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      {children?.(() => handleOpenChange(true))}
      <DialogContent
        className={cn(
          "max-h-[80vh] grid-rows-[auto_minmax(0,1fr)] gap-0 overflow-hidden p-0 pt-2.5",
          // The access pane only sits beside the form; the created key's summary is narrow.
          showAccessControls && !createdApiKey ? "lg:max-w-[62rem]" : "lg:max-w-[40rem]"
        )}
      >
        <NewApiKeyDialogHeader environment={environment} />
        {createdApiKey && submitted ? (
          <NewApiKeyCreated
            apiKey={createdApiKey}
            environment={environment}
            name={submitted.name}
            check={check}
            onClose={() => onOpenChange(false)}
          >
            {submitted.note ? (
              <NewApiKeySummaryRow label="Note">
                <TruncatedText
                  text={submitted.note}
                  tooltip={<span className="block max-w-xs break-words">{submitted.note}</span>}
                  className="min-w-0"
                />
              </NewApiKeySummaryRow>
            ) : null}
            <NewApiKeySummaryRow label="Access">
              <CreatedKeyAccess access={submitted.access} />
            </NewApiKeySummaryRow>
            <NewApiKeySummaryRow label="Expires">
              <CreatedKeyExpiry
                expiration={submitted.expiration}
                expiryDate={submitted.expiryDate}
              />
            </NewApiKeySummaryRow>
            <NewApiKeySummaryRow label="Allowed IPs">
              <ApiKeyAllowedIps ranges={submitted.ipRanges} focusable />
              {submitted.ipRanges.length === 0 ? <DefaultBadge /> : null}
            </NewApiKeySummaryRow>
          </NewApiKeyCreated>
        ) : (
          <fetcher.Form
            method="post"
            onSubmit={(event) => {
              setShowError(false);
              setSubmitted({
                name: name.trim(),
                note: note.trim(),
                expiration,
                expiryDate,
                ipRanges,
                access: submittedAccess(access),
              });
              const expired = expiryDate !== undefined && isApiKeyExpiryDayExpired(expiryDate);
              setExpiryError(expired);
              if (expired) event.preventDefault();
            }}
            className="grid min-h-0 grid-rows-[minmax(0,1fr)_auto]"
          >
            <input type="hidden" name="action" value="create" />
            {expiresAt ? (
              <input type="hidden" name="expiresAt" value={expiresAt.toISOString()} />
            ) : null}
            <ApiKeyAccessInputs access={access} />
            <div
              className={cn(
                "grid min-h-0 grid-cols-1 overflow-y-auto scrollbar-thin scrollbar-track-transparent scrollbar-thumb-surface-control",
                // The scrollbar runs beside the summary pane, so its track takes the pane's colour.
                showAccessControls &&
                  "lg:grid-cols-[minmax(0,1fr)_21rem] lg:scrollbar-track-background-deep"
              )}
            >
              <div className={cn("min-w-0 px-5 pb-4 pt-4", showAccessControls && "space-y-5")}>
                <div
                  className={cn(
                    "grid items-start gap-4 sm:grid-cols-[minmax(0,1fr)_16rem]",
                    showAccessControls && "border-b border-grid-dimmed pb-5"
                  )}
                >
                  <InputGroup fullWidth>
                    <Label htmlFor="api-key-name">Name</Label>
                    <Input
                      id="api-key-name"
                      name="name"
                      value={name}
                      onChange={(event) => setName(event.target.value)}
                      placeholder="e.g. Stripe webhooks"
                      maxLength={64}
                      autoComplete="off"
                      fullWidth
                    />
                    <Hint>Use a name that identifies where this key will be used.</Hint>
                  </InputGroup>

                  <InputGroup fullWidth>
                    <Label htmlFor="api-key-expiry">Expires</Label>
                    <ExpiryDatePicker
                      id="api-key-expiry"
                      presets={API_KEY_EXPIRY_PRESETS}
                      allowNever
                      expiration={expiration}
                      date={expiryDate}
                      onChange={(nextExpiration, date) => {
                        setExpiration(nextExpiration);
                        setExpiryDate(date);
                        setExpiryError(false);
                      }}
                    />
                    <Hint>
                      {expiration === "never"
                        ? "Works until you revoke it."
                        : "Expires at the end of the chosen day, UTC."}
                    </Hint>
                  </InputGroup>

                  <div className="sm:col-span-2">
                    <ApiKeyNoteInput value={note} onChange={setNote} />
                  </div>

                  <div className="sm:col-span-2">
                    <ApiKeyIpRangesField
                      entries={ipRanges}
                      onChange={setIpRanges}
                      allowPrivateIpRanges={allowPrivateIpRanges}
                      onDraftInvalidChange={setIpRangesDraftInvalid}
                    />
                  </div>
                </div>

                <ApiKeyAccessFields access={access} availableTasks={availableTasks} />
              </div>

              <ApiKeyAccessPane access={access} />
            </div>

            <div className="flex items-center justify-between gap-3 border-t border-grid-bright p-3">
              <DialogClose asChild>
                <Button variant="secondary/medium">Cancel</Button>
              </DialogClose>
              <div className="flex min-w-0 items-center gap-3">
                {(() => {
                  const error = expiryError
                    ? "This expiry date has passed. Choose another date."
                    : showError && actionData && !actionData.ok
                      ? actionData.error
                      : null;
                  const hint =
                    needsSelectedTask && selectedTasks.length === 0
                      ? "Pick at least one task, or switch to all tasks."
                      : "";
                  const warning = error ?? deletedPresetNote;
                  return (
                    <span
                      className={cn(
                        "min-w-0 truncate text-xs",
                        warning ? "text-error" : "text-text-dimmed"
                      )}
                    >
                      {warning ?? hint}
                    </span>
                  );
                })()}
                <Button
                  type="submit"
                  variant="primary/medium"
                  className="shrink-0"
                  disabled={
                    !name.trim() ||
                    isApiKeyNoteTooLong(note) ||
                    ipRangesDraftInvalid ||
                    !canSubmitAccess ||
                    fetcher.state !== "idle"
                  }
                  isLoading={fetcher.state !== "idle"}
                >
                  Create API key
                </Button>
              </div>
            </div>
          </fetcher.Form>
        )}
      </DialogContent>
    </Dialog>
  );
}

type SubmittedAccess = {
  /** Undefined without access controls: every key then gets full access. */
  isCustom?: boolean;
  text?: string;
  /** Set when the key is scoped to tasks; `taskIdentifiers` undefined means all tasks. */
  taskScope?: { taskIdentifiers?: string[] };
  isDefault: boolean;
};

/** What the access fields grant, as plain values to keep with a submission. */
function submittedAccess(access: ApiKeyAccessState): SubmittedAccess {
  if (!access.showAccessControls) return { isDefault: false };
  const { isCustom, catalogue, presets } = access;
  return {
    isCustom,
    text: isCustom
      ? catalogue
        ? summarizeCapabilities(catalogue, access.customCapabilities, presets).text
        : undefined
      : access.selectedPreset?.label,
    taskScope: access.usesTaskSelection
      ? { taskIdentifiers: access.needsSelectedTask ? [...access.selectedTasks] : undefined }
      : undefined,
    isDefault: !isCustom && access.presetId === defaultApiKeyPresetId(presets),
  };
}

/** What the new key can do: a preset's name, or Custom and a summary. */
function CreatedKeyAccess({ access }: { access: SubmittedAccess }) {
  // Without access controls, every key gets full access and there's nothing to choose.
  if (access.isCustom === undefined) return <span>Full access</span>;

  return (
    <>
      {access.isCustom ? (
        <Badge variant="extra-small" className="shrink-0">
          Custom
        </Badge>
      ) : null}
      {access.text ? <TruncatedText text={access.text} className="min-w-0" /> : null}
      {access.taskScope ? (
        <TaskScope taskIdentifiers={access.taskScope.taskIdentifiers} focusable />
      ) : null}
      {access.isDefault ? <DefaultBadge /> : null}
    </>
  );
}

/** When the new key expires: the day it ends and how far off that is. */
function CreatedKeyExpiry({
  expiration,
  expiryDate,
}: {
  expiration: string;
  expiryDate: Date | undefined;
}) {
  if (!expiryDate) {
    return (
      <>
        <span>Never</span>
        <span className="shrink-0 text-text-dimmed">works until you revoke it</span>
      </>
    );
  }

  const preset = API_KEY_EXPIRY_PRESETS.find((candidate) => candidate.value === expiration);
  // Both are local midnights standing for UTC days; rounding absorbs a DST hour.
  const days = Math.round((expiryDate.getTime() - apiKeyExpiryDay().getTime()) / 86_400_000);
  const relative = preset
    ? preset.label.toLowerCase()
    : days === 0
      ? "ends today"
      : `in ${days} ${days === 1 ? "day" : "days"}`;

  return (
    <>
      <span>{apiKeyExpiryEndDay(apiKeyExpiryTimestamp(expiryDate))}</span>
      <span className="shrink-0 text-text-dimmed">{relative}</span>
      {expiration === DEFAULT_EXPIRATION ? <DefaultBadge /> : null}
    </>
  );
}
