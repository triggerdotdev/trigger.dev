import { useState, type ComponentProps } from "react";
import { NoSymbolIcon } from "@heroicons/react/20/solid";
import { DialogClose } from "@radix-ui/react-dialog";
import { useFetcher } from "@remix-run/react";
import { EnvironmentCombo } from "~/components/environments/EnvironmentLabel";
import { Button } from "~/components/primitives/Buttons";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTrigger,
} from "~/components/primitives/Dialog";
import { Paragraph } from "~/components/primitives/Paragraph";

export function RevokePublicTokensDialog({
  canWrite,
  actionPath,
  environment,
}: {
  canWrite: boolean;
  actionPath: string;
  environment: ComponentProps<typeof EnvironmentCombo>["environment"];
}) {
  const [open, setOpen] = useState(false);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button
          variant="secondary/small"
          LeadingIcon={NoSymbolIcon}
          disabled={!canWrite}
          tooltip={canWrite ? undefined : "You don't have permission to manage API keys"}
        >
          Revoke public access tokens…
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader className="flex flex-row items-center gap-1.5">
          Revoke public access tokens
          <EnvironmentCombo
            environment={environment}
            className="text-base"
            iconClassName="size-5"
          />
        </DialogHeader>
        <RevokePublicTokensForm actionPath={actionPath} close={() => setOpen(false)} />
      </DialogContent>
    </Dialog>
  );
}

function RevokePublicTokensForm({ actionPath, close }: { actionPath: string; close: () => void }) {
  const fetcher = useFetcher();
  // The submission finished and the page is reloading.
  if (fetcher.state === "loading") close();

  return (
    <>
      <div className="mt-3 grid gap-3">
        <Paragraph variant="small">
          Every public access token issued for this environment and its branches without the secret
          key stops working now. This includes tokens returned when triggering runs and batches,
          wait token links, and Realtime and chat session tokens. Frontends using them need a new
          token.
        </Paragraph>
        <Paragraph variant="small">
          Tokens created with the secret key keep working until that key is regenerated. Waitpoint
          callback URLs keep working.
        </Paragraph>
      </div>
      <DialogFooter>
        <DialogClose asChild>
          <Button variant="tertiary/small">Cancel</Button>
        </DialogClose>
        <fetcher.Form method="post" action={actionPath}>
          <Button
            type="submit"
            name="action"
            value="revoke-public-tokens"
            variant="danger/small"
            disabled={fetcher.state !== "idle"}
          >
            Revoke tokens
          </Button>
        </fetcher.Form>
      </DialogFooter>
    </>
  );
}
