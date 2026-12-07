import { KeyIcon } from "@heroicons/react/20/solid";
import { DialogClose } from "@radix-ui/react-dialog";
import { useFetcher } from "@remix-run/react";
import { Button } from "~/components/primitives/Buttons";
import { Callout } from "~/components/primitives/Callout";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTrigger,
} from "~/components/primitives/Dialog";
import { Paragraph } from "~/components/primitives/Paragraph";

export function RootKeyInjectionBanner({
  disabled,
  disabledReason,
  actionPath,
}: {
  disabled: boolean;
  disabledReason?: string;
  actionPath: string;
}) {
  const fetcher = useFetcher();
  const actionLabel = disabled ? "Enable root key injection" : "Disable root key injection";

  return (
    <Callout
      variant="docs"
      icon={<KeyIcon className="mt-0.5 size-5 shrink-0 text-callout-docs" />}
      className="mx-2 mt-2 w-auto items-end"
      cta={
        <Dialog>
          <DialogTrigger asChild>
            <Button
              variant="secondary/small"
              className="shrink-0"
              disabled={Boolean(disabledReason)}
              tooltip={disabledReason}
            >
              {actionLabel}
            </Button>
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>{actionLabel}</DialogHeader>
            <div className="mt-3 grid gap-3">
              <Paragraph variant="small">
                {disabled
                  ? "New attempts in this environment will receive the root API key again."
                  : "New attempts in this environment will use run tokens instead of receiving the root API key."}
              </Paragraph>
              {!disabled && (
                <Paragraph variant="small">
                  Redeploy with a compatible CLI first. Runs pinned to older deployments stay on
                  those deployments and may fail to start their next attempt. Let those runs finish
                  before disabling injection.
                </Paragraph>
              )}
              <Paragraph variant="small">
                This does not revoke your root key or affect attempts already in progress.
              </Paragraph>
            </div>
            <DialogFooter>
              <DialogClose asChild>
                <Button variant="tertiary/small">Cancel</Button>
              </DialogClose>
              <fetcher.Form method="post" action={actionPath}>
                <input type="hidden" name="disabled" value={String(!disabled)} />
                <Button
                  type="submit"
                  name="action"
                  value="set-root-key-injection"
                  variant="primary/small"
                  disabled={fetcher.state !== "idle"}
                >
                  {actionLabel}
                </Button>
              </fetcher.Form>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      }
    >
      <div className="text-sm">
        <strong>Root key injection is {disabled ? "disabled" : "enabled"}</strong>
        <p className="text-text-dimmed">
          {disabled
            ? "New attempts use run tokens instead of receiving the root API key."
            : "Disable automatic root key delivery to new attempts in this environment."}
        </p>
      </div>
    </Callout>
  );
}
