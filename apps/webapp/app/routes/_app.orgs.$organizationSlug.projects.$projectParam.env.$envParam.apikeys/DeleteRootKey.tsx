import { TrashIcon } from "@heroicons/react/20/solid";
import { DialogClose } from "@radix-ui/react-dialog";
import { useFetcher } from "@remix-run/react";
import { useState, type ComponentProps } from "react";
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
import { Input } from "~/components/primitives/Input";
import { Paragraph } from "~/components/primitives/Paragraph";

export function DeleteRootKey({
  allowed,
  message,
  actionPath,
  environment,
}: {
  allowed: boolean;
  message: string;
  actionPath: string;
  environment: ComponentProps<typeof EnvironmentLabel>["environment"];
}) {
  const fetcher = useFetcher();
  const [confirmation, setConfirmation] = useState("");
  const projectWide = environment.type === "PRODUCTION";
  const label = projectWide ? "Delete all root keys" : "Delete root key";
  const scope = projectWide ? (
    "every environment in this project"
  ) : (
    <>
      {environment.type === "DEVELOPMENT" ? "your" : "the"}{" "}
      <EnvironmentLabel environment={environment} disableTooltip /> environment
      {environment.type !== "STAGING" && " and its branches"}
    </>
  );

  return (
    <Dialog onOpenChange={() => setConfirmation("")}>
      <DialogTrigger asChild>
        <Button
          variant="minimal/small"
          LeadingIcon={TrashIcon}
          leadingIconClassName="-mx-1 text-error"
          disabled={!allowed}
          tooltip={!allowed ? "You don't have permission to delete these root keys." : undefined}
        >
          <span className="text-text-bright">Delete</span>
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-dvh overflow-y-auto">
        <DialogHeader>{label}</DialogHeader>
        <fetcher.Form method="post" action={actionPath}>
          <div className="my-3 grid gap-3">
            <Paragraph variant="small">
              We recommend deleting your root key when practical and relying exclusively on named
              API keys.
            </Paragraph>
            <Paragraph variant="small">This deletes all root keys for {scope}.</Paragraph>
            <Paragraph variant="small">
              Make sure your Trigger.dev tasks don’t read <code>TRIGGER_SECRET_KEY</code> directly.
              Update your backend to use named API keys everywhere instead of the root key. Public
              access tokens and waitpoint callbacks signed with the root key will stop working.
            </Paragraph>
            <Callout variant="docs">{message}</Callout>
            <label className="text-sm" htmlFor="delete-root-key-confirmation">
              Type <strong>DELETE</strong> to confirm. This cannot be undone.
              <Input
                id="delete-root-key-confirmation"
                name="confirmation"
                autoComplete="off"
                value={confirmation}
                onChange={(event) => setConfirmation(event.target.value)}
              />
            </label>
          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="tertiary/small">
                Cancel
              </Button>
            </DialogClose>
            <Button
              type="submit"
              name="action"
              value="delete-root-key"
              variant="danger/small"
              disabled={confirmation !== "DELETE" || fetcher.state !== "idle"}
            >
              {label}
            </Button>
          </DialogFooter>
        </fetcher.Form>
      </DialogContent>
    </Dialog>
  );
}
