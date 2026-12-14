import { DocumentDuplicateIcon, ExclamationTriangleIcon } from "@heroicons/react/20/solid";
import { DialogClose, DialogTitle } from "@radix-ui/react-dialog";
import { ClipboardIcon } from "lucide-react";
import { useId, useState } from "react";
import { useTypedFetcher } from "remix-typedjson";
import { EnvironmentCombo } from "~/components/environments/EnvironmentLabel";
import { InlineCode } from "~/components/code/InlineCode";
import { Badge } from "~/components/primitives/Badge";
import { Button } from "~/components/primitives/Buttons";
import { Callout } from "~/components/primitives/Callout";
import { ClipboardField } from "~/components/primitives/ClipboardField";
import { Dialog, DialogContent, DialogHeader } from "~/components/primitives/Dialog";
import { FormButtons } from "~/components/primitives/FormButtons";
import { useCopy } from "~/hooks/useCopy";
import { Hint } from "~/components/primitives/Hint";
import { Paragraph } from "~/components/primitives/Paragraph";
import * as Property from "~/components/primitives/PropertyTable";
import { TextLink } from "~/components/primitives/TextLink";
import { TruncatedText } from "~/components/primitives/TruncatedText";
import { apiKeyPrefix } from "~/utils/apiKeyPrefix";
import { docsPath } from "~/utils/pathBuilder";
import { actionButtonProps } from "./ApiKeyActions";
import type { action, ApiKeyActionData } from "./route";

type DialogEnvironment = React.ComponentProps<typeof EnvironmentCombo>["environment"];

export function NewApiKeyDialogHeader({ environment }: { environment: DialogEnvironment }) {
  return (
    <DialogHeader className="flex flex-row items-center gap-1.5 px-5 pb-3">
      <DialogTitle asChild>
        <span>New API key</span>
      </DialogTitle>
      <EnvironmentCombo environment={environment} className="text-base" iconClassName="size-5" />
    </DialogHeader>
  );
}

/**
 * Holds a new key's dialog open until its secret has been copied: closing first asks instead.
 * Tracked per secret, so a newer key starts over.
 */
export function useCopyBeforeClose(apiKey: string | undefined) {
  // useCopy's own flag resets after a moment, so this keeps its own.
  const [copiedKey, setCopiedKey] = useState<string>();
  const [askedKey, setAskedKey] = useState<string>();
  const copied = apiKey !== undefined && copiedKey === apiKey;

  return {
    asking: !copied && apiKey !== undefined && askedKey === apiKey,
    markCopied: () => setCopiedKey(apiKey),
    /** Whether the dialog may close now. Before the secret is copied, asks first instead. */
    canClose: () => {
      if (apiKey === undefined || copied) return true;
      setAskedKey(apiKey);
      return false;
    },
  };
}

export type CopyBeforeClose = ReturnType<typeof useCopyBeforeClose>;

/** One line of a new key's summary: the label on the left, the value on the right. */
export function NewApiKeySummaryRow({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <Property.Item className="flex-row items-center justify-between gap-6 border-t border-grid-dimmed px-3 py-2 text-xs first:border-t-0">
      <Property.Label className="shrink-0 font-normal text-text-dimmed">{label}</Property.Label>
      <Property.Value className="flex min-w-0 items-center justify-end gap-1.5 text-text-bright">
        {children}
      </Property.Value>
    </Property.Item>
  );
}

/** Marks a summary value that was left at the create form's default. */
export function DefaultBadge() {
  return (
    <Badge variant="extra-small" className="shrink-0 text-text-dimmed">
      Default
    </Badge>
  );
}

/** A new key's secret, shown once, with a summary of the key. Asks before closing uncopied. */
export function NewApiKeyCreated({
  apiKey,
  environment,
  name,
  children,
  footnote,
  check,
  onClose,
}: {
  apiKey: string;
  environment: DialogEnvironment;
  name: string;
  /** Summary rows after the name. */
  children?: React.ReactNode;
  /** A line under the summary. */
  footnote?: React.ReactNode;
  check: CopyBeforeClose;
  /** Closes the dialog without asking. */
  onClose: () => void;
}) {
  const { copy } = useCopy(apiKey);
  const warningId = useId();

  return (
    <div className="flex flex-col gap-3 overflow-y-auto p-4">
      <Callout variant="info">
        This key is only shown once. Copy it before you close this dialog.
      </Callout>
      <ClipboardField
        secure
        value={apiKey}
        variant="secondary/medium"
        className="w-full"
        onCopy={check.markCopied}
      />
      <div className="flex flex-col gap-1.5">
        <Property.Table className="gap-y-0 rounded border border-grid-bright">
          <NewApiKeySummaryRow label="Name">
            <TruncatedText text={name} className="min-w-0" />
            <span className="shrink-0 font-mono text-xxs text-text-dimmed">
              {apiKeyPrefix(environment.type)}sk_…{apiKey.slice(-4)}
            </span>
          </NewApiKeySummaryRow>
          {children}
        </Property.Table>
        {footnote ? <Hint>{footnote}</Hint> : null}
      </div>
      <Hint className="flex items-start gap-1.5">
        <ExclamationTriangleIcon className="mt-px size-3.5 shrink-0 text-warning" />
        <span>
          Requires <InlineCode variant="extra-extra-small">@trigger.dev/sdk</InlineCode> 4.5.8+ for
          public tokens. {/* A new tab, so leaving for the docs can't lose the secret. */}
          <TextLink
            href={docsPath("apikeys#create-public-access-tokens")}
            target="_blank"
            rel="noreferrer"
          >
            Learn more
          </TextLink>
        </span>
      </Hint>
      {check.asking ? (
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-grid-bright pt-4">
          <Paragraph id={warningId} variant="small/bright" className="flex items-center gap-1.5">
            <ExclamationTriangleIcon className="size-4 shrink-0 text-warning" />
            You haven't copied this key.
          </Paragraph>
          <div className="ml-auto flex items-center gap-2">
            <Button variant="secondary/medium" onClick={onClose}>
              Close anyway
            </Button>
            {/* Done had focus and is gone: focus the safe choice, described by the warning. */}
            <Button
              variant="primary/medium"
              LeadingIcon={ClipboardIcon}
              autoFocus
              aria-describedby={warningId}
              // A failed write leaves the dialog open, so the key can still be copied by hand.
              onClick={async (event) => {
                if (await copy(event)) onClose();
              }}
            >
              Copy and close
            </Button>
          </div>
        </div>
      ) : (
        <FormButtons
          confirmButton={
            <DialogClose asChild>
              <Button variant="primary/medium">Done</Button>
            </DialogClose>
          }
        />
      )}
    </div>
  );
}

/** Duplicates a key in one request, with no form; the copy's secret then opens in a dialog. */
export function useDuplicateApiKey(actionPath: string, environmentId: string) {
  // Where a copy was made. Leaving that environment drops its secret for good, also when the
  // page comes back to it.
  const [duplicatedOn, setDuplicatedOn] = useState<string>();
  if (duplicatedOn !== undefined && duplicatedOn !== environmentId) setDuplicatedOn(undefined);
  const fetcher = useTypedFetcher<typeof action>();
  const [dismissed, setDismissed] = useState<string>();
  const data = fetcher.data as ApiKeyActionData | undefined;
  const duplicated =
    fetcher.state === "idle" &&
    data?.ok &&
    data.action === "duplicate" &&
    duplicatedOn === environmentId &&
    data.apiKey !== dismissed
      ? data
      : undefined;

  return {
    duplicated,
    isDuplicating: fetcher.state !== "idle",
    duplicate: (apiKeyId: string) => {
      setDuplicatedOn(environmentId);
      fetcher.submit({ action: "duplicate", apiKeyId }, { method: "post", action: actionPath });
    },
    dismiss: () => setDismissed(duplicated?.apiKey),
  };
}

export function DuplicateApiKeyMenuItem({
  canWrite,
  isDuplicating,
  onDuplicate,
}: {
  canWrite: boolean;
  isDuplicating: boolean;
  onDuplicate: () => void;
}) {
  return (
    <Button
      {...actionButtonProps("menu")}
      LeadingIcon={DocumentDuplicateIcon}
      disabled={!canWrite || isDuplicating}
      tooltip={canWrite ? undefined : "You don't have permission to create API keys"}
      onClick={onDuplicate}
    >
      Duplicate
    </Button>
  );
}

/** The New API key dialog's success state, opened for a copy that was made without the form. */
export function DuplicatedApiKeyDialog({
  duplicated,
  environment,
  onDismiss,
}: {
  duplicated: { apiKey: string; name: string } | undefined;
  environment: DialogEnvironment;
  onDismiss: () => void;
}) {
  const check = useCopyBeforeClose(duplicated?.apiKey);

  return (
    <Dialog
      open={duplicated !== undefined}
      onOpenChange={(open) => !open && check.canClose() && onDismiss()}
    >
      <DialogContent
        className="max-h-[80vh] grid-rows-[auto_minmax(0,1fr)] gap-0 overflow-hidden p-0 pt-2.5 lg:max-w-[40rem]"
        // The secret can't be shown again, so a stray click on the page must not close this.
        closeOnOutsideClick={false}
        // The secret field unmasks on focus and would be the first thing focused: focus the
        // dialog instead, so the secret stays masked until the user goes to it.
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus();
        }}
      >
        <NewApiKeyDialogHeader environment={environment} />
        {duplicated ? (
          <NewApiKeyCreated
            apiKey={duplicated.apiKey}
            environment={environment}
            name={duplicated.name}
            footnote="Same access, tasks, note and allowed IPs as the original. Its lifetime counts from today."
            check={check}
            onClose={onDismiss}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
