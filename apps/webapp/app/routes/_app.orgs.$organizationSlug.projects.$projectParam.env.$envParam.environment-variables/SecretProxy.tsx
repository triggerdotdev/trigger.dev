import { PencilSquareIcon, XMarkIcon } from "@heroicons/react/20/solid";
import { AgentVaultIcon } from "~/assets/icons/AgentVaultIcon";
import { DialogClose } from "@radix-ui/react-dialog";
import { useFetcher } from "@remix-run/react";
import { useEnvironment } from "~/hooks/useEnvironment";
import { useOrganization } from "~/hooks/useOrganizations";
import { useProject } from "~/hooks/useProject";
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useDocsLink } from "~/components/DocsPanel";
import { Button } from "~/components/primitives/Buttons";
import { Callout } from "~/components/primitives/Callout";
import { Input } from "~/components/primitives/Input";
import { Label } from "~/components/primitives/Label";
import { Paragraph } from "~/components/primitives/Paragraph";
import { Popover, PopoverContent, PopoverTrigger } from "~/components/primitives/Popover";
import { ShortcutKey } from "~/components/primitives/ShortcutKey";
import { TextLink } from "~/components/primitives/TextLink";
import { SimpleTooltip } from "~/components/primitives/Tooltip";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTrigger,
} from "~/components/primitives/Dialog";
import { cn } from "~/utils/cn";
import { RUNS_ONLY } from "~/v3/environmentVariables/dashboardAvailability";
import { AvailabilityField } from "./AvailabilityField";
import {
  DEFAULT_PROXY_ALLOWED_HEADERS,
  isAllowedProxyHeader,
  MAX_PROXY_ALLOWED_HEADERS,
  MAX_PROXY_ALLOWED_HOSTS,
} from "~/services/secretProxy/proxyPolicy";
import {
  readingAvailability,
  useEnvironmentVariablesActionPath,
  useEnvironmentVariablesPageData,
  type MaskedEnvironmentVariable,
} from "./EnvironmentVariableControls";

/**
 * The NavBar's Secret Proxy control. Shown while Secret Proxy can be enabled, and after: an enable
 * button while it is off, a quiet status button with a popover once it is on.
 */
export function SecretProxyHeaderAction({
  enabled,
  disable,
}: {
  enabled: boolean;
  disable?: { blocked: boolean } | null;
}) {
  return enabled ? <SecretProxyStatus disable={disable} /> : <EnableVaultButton />;
}

function EnableVaultButton() {
  const secretProxyDocs = useDocsLink()("secret-proxy");
  const fetcher = useFetcher<{ success?: boolean }>();
  const actionPath = useEnvironmentVariablesActionPath();
  const [isOpen, setIsOpen] = useState(false);

  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data?.success) {
      // oxlint-disable-next-line react/set-state-in-effect -- Closes once Vault is on.
      setIsOpen(false);
    }
  }, [fetcher.state, fetcher.data]);

  return (
    <Dialog open={isOpen} onOpenChange={setIsOpen}>
      <SimpleTooltip
        asChild
        tabbable
        side="bottom"
        className="lg:hidden"
        content="Enable Secret Proxy"
        button={
          <span className="flex">
            <DialogTrigger asChild>
              <Button
                variant="secondary/small"
                LeadingIcon={AgentVaultIcon}
                leadingIconClassName="text-indigo-400"
              >
                <span className="max-lg:sr-only">Enable Secret Proxy</span>
              </Button>
            </DialogTrigger>
          </span>
        }
      />
      <DialogContent>
        <DialogHeader>Enable Secret Proxy</DialogHeader>
        <div className="mt-3 grid gap-3 text-sm">
          <Paragraph variant="small" className="font-normal">
            Secret Proxy keeps secrets out of task code. It adds the real values only to outbound
            requests to allowed domains.{" "}
            <TextLink {...secretProxyDocs} target="_blank" rel="noreferrer">
              Read the docs
            </TextLink>
          </Paragraph>
          <Paragraph variant="small">Enabling Secret Proxy for this project means:</Paragraph>
          <ul className="list-disc space-y-1 pl-5 text-text-dimmed">
            <li>
              All new runs in this project's deployed environments will run on our Firecracker
              infrastructure.
            </li>
            <li>Those runs can use Secret Proxy.</li>
            <li>
              Only secrets you add to Secret Proxy change behavior. Other environment variables work
              as before.
            </li>
          </ul>
        </div>
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="tertiary/small">Cancel</Button>
          </DialogClose>
          <fetcher.Form method="post" action={actionPath}>
            <Button
              type="submit"
              name="action"
              value="enable-vault"
              variant="primary/small"
              disabled={fetcher.state !== "idle"}
            >
              Enable Secret Proxy
            </Button>
          </fetcher.Form>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const vaultPillClassName =
  "inline-flex min-h-6 items-center gap-1 rounded-full border border-indigo-500/40 bg-indigo-500/10 px-2 font-mono text-xs text-indigo-300";

/** One allowed domain or header of a Secret Proxy value. */
export function VaultPill({ value }: { value: string }) {
  return (
    <span className={cn(vaultPillClassName, "max-w-full")}>
      <AgentVaultIcon className="size-3 shrink-0" />
      <span className="min-w-0 wrap-anywhere">{value}</span>
    </span>
  );
}

export function VaultDomains({ hosts }: { hosts: string[] }) {
  const [first, ...rest] = hosts;
  if (!first) return null;
  const pill = (
    <span className={cn(vaultPillClassName, "ml-2 max-w-full align-middle")}>
      <AgentVaultIcon className="size-3 shrink-0" />
      <span className="truncate">{first}</span>
      {rest.length > 0 && <span className="text-indigo-400">+{rest.length}</span>}
    </span>
  );
  return rest.length ? (
    <SimpleTooltip
      button={pill}
      content={
        <ul className="font-mono text-xs">
          {hosts.map((host) => (
            <li key={host}>{host}</li>
          ))}
        </ul>
      }
    />
  ) : (
    pill
  );
}

export function SealedInVault() {
  return (
    <div className="flex items-center gap-x-1">
      <AgentVaultIcon className="size-3 shrink-0 text-indigo-500" />
      <span className="text-xs text-text-dimmed">Protected by Secret Proxy</span>
    </div>
  );
}

export function DomainInput({
  domains,
  onChange,
}: {
  domains: string[];
  onChange: (domains: string[]) => void;
}) {
  return (
    <PillListInput
      id="vault-domains"
      name="domains"
      label="Allowed domains"
      placeholder="api.example.com"
      max={MAX_PROXY_ALLOWED_HOSTS}
      values={domains}
      onChange={onChange}
    />
  );
}

/** The request headers a Secret Proxy value may be placed in. */
export function HeaderInput({
  headers,
  onChange,
}: {
  headers: string[];
  onChange: (headers: string[]) => void;
}) {
  const invalid = headers.filter((header) => !isAllowedProxyHeader(header));
  return (
    <div className="grid gap-1">
      <PillListInput
        id="vault-headers"
        name="headers"
        label="Allowed headers"
        placeholder="authorization"
        max={MAX_PROXY_ALLOWED_HEADERS}
        values={headers}
        onChange={onChange}
      />
      {invalid.length > 0 && (
        <p role="alert" className="text-xs text-error wrap-anywhere">
          Can't use {invalid.join(", ")}. Enter header names like <code>authorization</code> or{" "}
          <code>x-api-key</code>. Routing and proxy headers such as <code>host</code> aren't
          allowed.
        </p>
      )}
    </div>
  );
}

/**
 * A list of lowercase names entered as pills, submitted comma-separated in a hidden `name` field.
 * Space, comma, Enter and Tab end a name. Names aren't checked here: the server refuses an invalid
 * list, so nothing entered is silently dropped.
 */
function PillListInput({
  id,
  name,
  label,
  placeholder,
  max,
  values,
  onChange,
}: {
  id: string;
  name: string;
  label: string;
  placeholder: string;
  max: number;
  values: string[];
  onChange: (values: string[]) => void;
}) {
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  const add = (text: string) => {
    const entered = text
      .toLowerCase()
      .split(/[\s,]+/)
      .filter((value) => value && !values.includes(value));
    if (entered.length) onChange([...new Set([...values, ...entered])].slice(0, max));
    setDraft("");
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const hasDraft = draft.trim() !== "";
    if ((event.key === "Enter" || (event.key === "Tab" && !event.shiftKey)) && hasDraft) {
      event.preventDefault();
      add(draft);
    } else if (event.key === "Enter") {
      event.preventDefault();
    } else if (event.key === "Backspace" && draft === "" && values.length) {
      event.preventDefault();
      onChange(values.slice(0, -1));
    }
  };

  return (
    <div className="grid gap-1">
      <div className="flex items-center justify-between gap-2">
        <Label htmlFor={id}>{label}</Label>
        <span className="hidden items-center whitespace-nowrap text-xs text-text-dimmed sm:flex">
          <span className="sr-only">Press Enter or Tab to add</span>
          <span aria-hidden="true" className="flex items-center">
            Press
            <ShortcutKey shortcut={{ key: "enter" }} variant="small" className="mr-1" />
            or
            <ShortcutKey shortcut={{ key: "tab" }} variant="small" className="mr-1 capitalize" />
            to add
          </span>
        </span>
      </div>
      <input type="hidden" name={name} value={values.join(",")} />
      {/* oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- Clicking the empty space focuses the input; keyboard users tab to it. */}
      <div
        className="flex min-h-9 cursor-text flex-wrap items-center gap-1 rounded border border-border-bright/50 bg-input-bg p-1 shadow-xs transition has-[input:focus]:ring-1 has-[input:focus]:ring-border-bright"
        onClick={(event) => {
          if (event.target === event.currentTarget) inputRef.current?.focus();
        }}
      >
        {values.map((value) => (
          <span
            key={value}
            className={cn(vaultPillClassName, "min-h-7 min-w-0 max-w-full gap-0.5 pr-0.5 text-sm")}
          >
            <span className="min-w-0 wrap-anywhere">{value}</span>
            <button
              type="button"
              aria-label={`Remove ${value}`}
              onClick={() => {
                onChange(values.filter((item) => item !== value));
                inputRef.current?.focus();
              }}
              className="flex size-6 flex-none items-center justify-center rounded-full outline-none transition hover:bg-indigo-500/20 focus-visible:ring-1 focus-visible:ring-indigo-500"
            >
              <XMarkIcon className="size-4" />
            </button>
          </span>
        ))}
        <input
          ref={inputRef}
          id={id}
          value={draft}
          onChange={(event) => {
            const value = event.target.value;
            // A space or comma ends a name; whatever follows it stays in the input.
            if (!/[\s,]/.test(value)) return setDraft(value);
            const parts = value.split(/[\s,]+/);
            const rest = parts.pop() ?? "";
            add(parts.join(" "));
            setDraft(rest);
          }}
          onKeyDown={onKeyDown}
          onPaste={(event) => {
            const text = event.clipboardData.getData("text");
            if (!/[\s,]/.test(text.trim())) return;
            event.preventDefault();
            add(`${draft} ${text}`);
          }}
          onBlur={() => add(draft)}
          placeholder={values.length ? undefined : placeholder}
          spellCheck={false}
          autoComplete="off"
          disabled={values.length >= max}
          className="h-7 min-w-[10rem] flex-1 border-none bg-transparent px-1 py-0 font-mono text-sm text-text-bright outline-none placeholder:text-text-dimmed focus:ring-0"
        />
      </div>
    </div>
  );
}

/**
 * Secret Proxy is on. Platform admins also get Disable, refused while the project has Secret
 * Proxy values.
 */
function SecretProxyStatus({ disable }: { disable?: { blocked: boolean } | null }) {
  const secretProxyDocs = useDocsLink()("secret-proxy");
  const organization = useOrganization();
  const project = useProject();
  const environment = useEnvironment();
  const fetcher = useFetcher<{ error?: string }>();
  const [isOpen, setIsOpen] = useState(false);
  return (
    <Popover open={isOpen} onOpenChange={setIsOpen}>
      <SimpleTooltip
        asChild
        tabbable
        side="bottom"
        className="lg:hidden"
        content="Secret Proxy on"
        button={
          <span className="flex">
            <PopoverTrigger asChild>
              <Button
                variant="minimal/small"
                LeadingIcon={AgentVaultIcon}
                leadingIconClassName="text-indigo-400"
              >
                <span className="max-lg:sr-only">Secret Proxy on</span>
              </Button>
            </PopoverTrigger>
          </span>
        }
      />
      <PopoverContent align="end" side="bottom" sideOffset={4} className="w-80 min-w-0 p-3">
        <div className="flex items-center gap-2">
          <AgentVaultIcon className="size-4 shrink-0 text-indigo-400" />
          <p className="text-sm font-medium text-text-bright">Secret Proxy is on</p>
        </div>
        <p className="mt-2 text-sm text-text-dimmed">
          Secret Proxy keeps secrets out of task code. It adds the real values only to outbound
          requests to allowed domains.
        </p>
        <p className="mt-2 text-sm text-text-dimmed">
          To protect a value, open its row menu and choose{" "}
          <span className="text-text-bright">To Secret Proxy…</span>
        </p>
        {disable?.blocked && (
          <p className="mt-2 text-xs text-text-dimmed">
            Delete this project's Secret Proxy values before disabling Secret Proxy.
          </p>
        )}
        {disable && fetcher.data?.error && (
          <p role="alert" className="mt-2 text-xs text-error wrap-anywhere">
            {fetcher.data.error}
          </p>
        )}
        <div className="mt-3 flex items-center justify-between gap-2 text-sm">
          <TextLink
            {...secretProxyDocs}
            target="_blank"
            rel="noreferrer"
            onClick={(event) => {
              secretProxyDocs.onClick?.(event);
              // The docs panel opens where the popover is, so get out of its way.
              setIsOpen(false);
            }}
          >
            Read the docs
          </TextLink>
          {disable && (
            <fetcher.Form
              method="post"
              action={`/resources/orgs/${organization.slug}/projects/${project.slug}/env/${environment.slug}/vault/disable`}
              className="flex shrink-0"
            >
              <Button
                type="submit"
                variant="secondary/small"
                disabled={disable.blocked || fetcher.state !== "idle"}
              >
                Disable Secret Proxy
              </Button>
            </fetcher.Form>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function EditVaultValueButton({ variable }: { variable: MaskedEnvironmentVariable }) {
  return (
    <VaultValueDialog
      variable={variable}
      trigger={
        <Button
          variant="small-menu-item"
          LeadingIcon={PencilSquareIcon}
          fullWidth
          textAlignLeft
          aria-label={`Edit ${variable.key} in Secret Proxy`}
        />
      }
    />
  );
}

/**
 * Takes a value out of Vault, behind a confirmation: runs already using it lose access to it, so
 * it should be rare.
 */
function RemoveFromVaultButton({
  variable,
  onRemoved,
}: {
  variable: MaskedEnvironmentVariable;
  onRemoved: () => void;
}) {
  const actionPath = useEnvironmentVariablesActionPath();
  const fetcher = useFetcher<{ success?: boolean; error?: string }>();
  const [isOpen, setIsOpen] = useState(false);

  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data?.success) {
      // oxlint-disable-next-line react/set-state-in-effect -- Closes once the removal went through.
      setIsOpen(false);
      onRemoved();
    }
  }, [fetcher.state, fetcher.data, onRemoved]);

  return (
    <Dialog open={isOpen} onOpenChange={setIsOpen}>
      <DialogTrigger asChild>
        <Button type="button" variant="tertiary/small">
          Remove from Secret Proxy
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader className="wrap-anywhere">
          Remove {variable.key} from Secret Proxy?
        </DialogHeader>
        <div className="mt-3 grid gap-3 text-sm">
          <Callout variant="error">
            <Paragraph variant="small" className="font-normal text-callout-error-text">
              Running tasks already using this value will fail to reach the allowed domains.
            </Paragraph>
          </Callout>
          <ul className="list-disc space-y-1 pl-5 text-text-dimmed">
            <li>The value stays secret in the dashboard.</li>
            <li>
              New runs get it as an ordinary environment variable, readable by your task code and
              sent to any domain.
            </li>
            <li>The domain restriction is removed.</li>
          </ul>
          {fetcher.data?.error && (
            <p role="alert" className="text-error wrap-anywhere">
              {fetcher.data.error}
            </p>
          )}
        </div>
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="primary/small">Keep in Secret Proxy</Button>
          </DialogClose>
          <Button
            variant="danger/small"
            disabled={fetcher.state !== "idle"}
            onClick={() =>
              fetcher.submit(
                {
                  action: "remove-from-vault",
                  id: variable.id,
                  environmentId: variable.environment.id,
                },
                { method: "post", action: actionPath }
              )
            }
          >
            Remove from Secret Proxy
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Moves a value into Secret Proxy, or edits a proxied value and its domains and headers. */
export function VaultValueDialog({
  variable,
  trigger,
}: {
  variable: MaskedEnvironmentVariable;
  trigger: ReactNode;
}) {
  const isVault = variable.vaultHosts !== undefined;
  const availabilityEnabled = useEnvironmentVariablesPageData()?.availabilityEnabled;
  const leavesBuilds = availabilityEnabled && readingAvailability(variable.availability).builds;
  const actionPath = useEnvironmentVariablesActionPath();
  const fetcher = useFetcher<{ success?: boolean; error?: string }>();
  const [isOpen, setIsOpen] = useState(false);
  const [domains, setDomains] = useState<string[]>([]);
  const [headers, setHeaders] = useState<string[]>([]);

  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data?.success) {
      // oxlint-disable-next-line react/set-state-in-effect -- Closes once the save went through.
      setIsOpen(false);
    }
  }, [fetcher.state, fetcher.data]);

  return (
    <Dialog
      open={isOpen}
      onOpenChange={(open) => {
        setIsOpen(open);
        if (open) {
          setDomains(variable.vaultConfiguredHosts ?? variable.vaultHosts ?? []);
          setHeaders(
            variable.vaultConfiguredHeaders ??
              variable.vaultHeaders ??
              DEFAULT_PROXY_ALLOWED_HEADERS
          );
        }
      }}
    >
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent closeOnOutsideClick={false} className="max-h-[85vh] overflow-y-auto">
        <DialogHeader>{isVault ? "Edit Secret Proxy value" : "Move to Secret Proxy"}</DialogHeader>
        <fetcher.Form className="mt-3 grid gap-4 text-sm" method="post" action={actionPath}>
          <input type="hidden" name="action" value="save-vault" />
          <input type="hidden" name="id" value={variable.id} />
          <input type="hidden" name="environmentId" value={variable.environment.id} />
          {isVault ? (
            <div className="grid gap-1">
              <Label htmlFor="vault-value">Value</Label>
              <Input
                id="vault-value"
                name="value"
                type="password"
                autoComplete="new-password"
                placeholder="Leave empty to keep the current value"
                fullWidth
              />
            </div>
          ) : (
            <p className="wrap-anywhere">
              Secret Proxy will only send <strong>{variable.key}</strong> in the headers below, in
              requests to the domains below.
            </p>
          )}
          <DomainInput domains={domains} onChange={setDomains} />
          <HeaderInput headers={headers} onChange={setHeaders} />
          {isVault && availabilityEnabled && (
            <AvailabilityField availability={RUNS_ONLY} onChange={() => {}} touched={false} vault />
          )}
          {!isVault && (
            <Callout variant="warning">
              <Paragraph variant="small" className="font-normal text-callout-warning-text">
                {leavesBuilds
                  ? "Builds stop reading this value: a value protected by Secret Proxy is available in runs only. It cannot be read after sealing."
                  : "This value won’t be available during builds or readable after sealing."}{" "}
                Runs that already started will not lose access. Rotate the credential after moving
                if needed.
              </Paragraph>
            </Callout>
          )}
          {fetcher.data?.error && (
            <p role="alert" className="text-error wrap-anywhere">
              {fetcher.data.error}
            </p>
          )}
          <DialogFooter>
            {isVault ? (
              // Only a value in Vault itself, and not also through its Preview value: that one
              // has to leave first.
              variable.vaultConfiguredHosts && !variable.vaultInherited ? (
                <RemoveFromVaultButton variable={variable} onRemoved={() => setIsOpen(false)} />
              ) : (
                <span />
              )
            ) : (
              <DialogClose asChild>
                <Button type="button" variant="tertiary/medium">
                  Cancel
                </Button>
              </DialogClose>
            )}
            <Button
              type="submit"
              variant={isVault ? "primary/small" : "primary/medium"}
              disabled={!domains.length || !headers.length || fetcher.state !== "idle"}
            >
              {isVault ? "Save" : "Move to Secret Proxy"}
            </Button>
          </DialogFooter>
        </fetcher.Form>
      </DialogContent>
    </Dialog>
  );
}
