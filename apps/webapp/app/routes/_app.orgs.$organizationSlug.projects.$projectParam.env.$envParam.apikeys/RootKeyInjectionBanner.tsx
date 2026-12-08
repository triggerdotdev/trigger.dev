import type { ComponentProps } from "react";
import { KeyIcon } from "@heroicons/react/20/solid";
import { DialogClose } from "@radix-ui/react-dialog";
import { useFetcher } from "@remix-run/react";
import { EnvironmentLabel } from "~/components/environments/EnvironmentLabel";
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
import { cn } from "~/utils/cn";

export function RootKeyInjectionBanner({
  disabled,
  projectWide,
  readiness,
  disabledReason,
  canChange,
  actionPath,
  environment,
}: {
  disabled: boolean;
  projectWide: boolean;
  readiness?: { blocked: boolean; message: string } | null;
  disabledReason?: string;
  canChange: boolean;
  actionPath: string;
  environment: ComponentProps<typeof EnvironmentLabel>["environment"];
}) {
  const fetcher = useFetcher();
  const isProduction = environment.type === "PRODUCTION";
  const isDevelopment = environment.type === "DEVELOPMENT";
  const actionLabel = disabled ? "Re-enable root key injection" : "Disable root key injection";
  const environmentScope = (
    <>
      in {isDevelopment ? "your" : "the"}{" "}
      <EnvironmentLabel environment={environment} disableTooltip truncate={false} /> environment
    </>
  );
  const scope = isProduction || projectWide ? "for this project" : environmentScope;

  return (
    <Callout
      variant={disabled ? "success" : "docs"}
      icon={!disabled && <KeyIcon className="mt-0.5 size-5 shrink-0 text-callout-docs" />}
      className={cn("mx-2 mt-2 w-auto", !disabled && "items-end")}
      cta={
        canChange && (
          <Dialog>
            <DialogTrigger asChild>
              <Button
                variant={disabled ? "tertiary/small" : "secondary/small"}
                className="shrink-0"
                disabled={Boolean(disabledReason)}
                tooltip={disabledReason}
              >
                {disabled ? "Re-enable" : actionLabel}
              </Button>
            </DialogTrigger>
            <DialogContent>
              <DialogHeader>{actionLabel}</DialogHeader>
              <div className="mt-3 grid gap-3">
                <Paragraph variant="small">
                  {disabled ? "Re-enable" : "Disable"} <code>TRIGGER_SECRET_KEY</code> injection for
                  every run {isProduction ? "in this project" : environmentScope}.
                </Paragraph>
                {disabled && isProduction && (
                  <Paragraph variant="small">
                    Environments with injection disabled keep their setting.
                  </Paragraph>
                )}
                {!disabled && (isDevelopment || isProduction) && (
                  <Paragraph variant="small">
                    Update your development CLI to the latest version.
                  </Paragraph>
                )}
                {!disabled && readiness && (
                  <Callout variant={readiness.blocked ? "warning" : "docs"}>
                    {readiness.message}
                  </Callout>
                )}
                {!disabled && (
                  <Paragraph variant="small">
                    Check your task code and dependencies for direct uses of{" "}
                    <code>TRIGGER_SECRET_KEY</code>. They may stop working without the injected key.
                  </Paragraph>
                )}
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
                    disabled={fetcher.state !== "idle" || (!disabled && readiness?.blocked)}
                  >
                    {actionLabel}
                  </Button>
                </fetcher.Form>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        )
      }
    >
      {disabled ? (
        <div className="text-sm">
          <strong>Root key injection is disabled</strong> {scope}
        </div>
      ) : (
        <div className="text-sm">
          <strong>Root key injection is enabled</strong>
          <p className="text-text-dimmed">
            Disable automatic root key delivery to new attempts {scope}.
          </p>
        </div>
      )}
    </Callout>
  );
}
