import { CheckCircleIcon } from "@heroicons/react/20/solid";
import { DialogClose } from "@radix-ui/react-dialog";
import { Form, useLocation } from "@remix-run/react";
import { type ReactNode, useState } from "react";
import { SlackColorIcon } from "~/assets/icons/SlackColorIcon";
import { slackConnectState } from "~/components/slackConnectState";
import { Feedback } from "~/components/Feedback";
import { SideMenuItemButton } from "~/components/navigation/SideMenuItem";
import { Button, LinkButton } from "~/components/primitives/Buttons";
import { Dialog, DialogContent, DialogHeader, DialogTrigger } from "~/components/primitives/Dialog";
import { FormButtons } from "~/components/primitives/FormButtons";
import { Paragraph } from "~/components/primitives/Paragraph";
import { PermissionButton } from "~/components/primitives/PermissionButton";
import { SettingsHeader, SettingsRow } from "~/components/primitives/SettingsLayout";
import { TextLink } from "~/components/primitives/TextLink";
import { useFeatureFlags } from "~/hooks/useFeatureFlags";
import { useCanManageBillingLimits, useOrganization } from "~/hooks/useOrganizations";
import { useShowSelfServe } from "~/hooks/useShowSelfServe";
import { useUser } from "~/hooks/useUser";
import { useCurrentPlan } from "~/routes/_app.orgs.$organizationSlug/route";
import { accountPath, slackSupportInvitePath, v3BillingPath } from "~/utils/pathBuilder";

const TITLE = "Chat with us on Slack";
const DESCRIPTION = "Get support from the Trigger.dev team in a private Slack Connect channel.";
const CHANNEL = "a private Slack Connect channel with the Trigger.dev team";
const ARCHIVED =
  "Your Slack channel with the Trigger.dev team is archived. Contact us and we'll reopen it.";

function useSlackConnect() {
  const featureFlags = useFeatureFlags();
  return slackConnectState({
    support: useCurrentPlan()?.v3Subscription?.plan?.limits.support,
    hasAccess: featureFlags.hasSlackSupportAccess === true,
    connected: featureFlags.hasSlackSupportChannel === true,
    archived: featureFlags.slackSupportChannelArchived === true,
  });
}

/** Help & Feedback menu item. The menu hosts the dialog outside its popover, so closing the menu can't unmount it. */
export function SlackConnectMenuItem({ onClick }: { onClick: () => void }) {
  const { offer, connected } = useSlackConnect();
  // A connected org can only invite more teammates; a downgraded one still in its grace period has nothing to offer.
  if (!offer || (connected && offer !== "invite")) return null;

  return (
    <SideMenuItemButton
      icon={SlackColorIcon}
      // Brand logos have no internal padding, so they render one step smaller (as in the org menu).
      iconClassName="size-4 ml-0.5"
      name={TITLE}
      data-action="slack-support"
      onClick={onClick}
    />
  );
}

/** Org settings section. Always there with billing, whatever the Help & Feedback menu shows. */
export function SlackConnectSettingsSection() {
  const { offer, connected, archived } = useSlackConnect();
  const organization = useOrganization();
  const showSelfServe = useShowSelfServe();
  if (!offer) return null;
  // Free plans that can upgrade go straight to Billing; the modal would only repeat the row.
  const upgrade = offer === "upgrade" && showSelfServe;

  const action = connected ? (
    <div className="flex items-center gap-3">
      <span className="flex items-center gap-1 text-xs text-success">
        <CheckCircleIcon className="size-3.5" />
        Connected
      </span>
      {/* Teammates who joined later still need their own invite. A downgraded org can't send one. */}
      {offer === "invite" ? (
        <SlackConnectDialog trigger={<Button variant="secondary/small">Invite me</Button>} />
      ) : null}
    </div>
  ) : offer === "contact" ? (
    <Feedback button={<Button variant="secondary/small">Contact us</Button>} defaultValue="help" />
  ) : upgrade ? (
    <LinkButton variant="secondary/small" to={v3BillingPath(organization)}>
      Upgrade
    </LinkButton>
  ) : (
    <SlackConnectDialog trigger={<Button variant="secondary/small">Set up</Button>} />
  );

  return (
    <div>
      <SettingsHeader title="Support" />
      <SettingsRow
        action={action}
        icon={<SlackColorIcon className="size-6 shrink-0" />}
        title={TITLE}
        description={
          connected
            ? `Your team has ${CHANNEL}.`
            : offer === "contact"
              ? ARCHIVED
              : offer === "upgrade"
                ? archived
                  ? "Your Slack channel with the Trigger.dev team was archived when your plan changed. Upgrade to Pro to reopen it."
                  : `${DESCRIPTION} Included on Pro.`
                : DESCRIPTION
        }
      />
    </div>
  );
}

export function SlackConnectDialog({
  trigger,
  onCloseAutoFocus,
  ...controlled
}: {
  trigger?: ReactNode;
  /** Pass both to open it from outside, e.g. from a menu that closes on click. */
  open?: boolean;
  setOpen?: (open: boolean) => void;
  /** Without a trigger, Radix has nowhere to return focus on close; the opener says where. */
  onCloseAutoFocus?: (event: Event) => void;
}) {
  const [localOpen, setLocalOpen] = useState(false);
  const open = controlled.open ?? localOpen;
  const setOpen = controlled.setOpen ?? setLocalOpen;
  const organization = useOrganization();
  const user = useUser();
  const location = useLocation();
  const showSelfServe = useShowSelfServe();
  const canManageBillingLimits = useCanManageBillingLimits();
  const { offer, connected } = useSlackConnect();

  const email = <span className="text-text-bright">{user.email}</span>;
  const body =
    offer === "contact" ? (
      ARCHIVED
    ) : offer === "invite" ? (
      connected ? (
        <>
          Your team already has {CHANNEL}. We'll send an invite to join it to {email}.
        </>
      ) : (
        <>
          Your plan includes {CHANNEL} for support. We'll send an invite to {email}.
        </>
      )
    ) : showSelfServe ? (
      `Upgrade to Pro for ${CHANNEL}.`
    ) : (
      `Pro plans include ${CHANNEL}. Ask us and we'll add it to your plan.`
    );

  const confirmButton =
    offer === "contact" ? (
      <Feedback button={<Button variant="primary/medium">Contact us</Button>} defaultValue="help" />
    ) : offer === "invite" ? (
      <Form
        method="post"
        action={slackSupportInvitePath(organization)}
        onSubmit={() => setOpen(false)}
      >
        <input type="hidden" name="redirectPath" value={`${location.pathname}${location.search}`} />
        <PermissionButton
          type="submit"
          variant="primary/medium"
          hasPermission={canManageBillingLimits}
          noPermissionTooltip="You don't have permission to request a Slack invite"
        >
          Send invite
        </PermissionButton>
      </Form>
    ) : showSelfServe ? (
      // Close first: the help menu persists across pages, so the dialog would stay open over Billing.
      <LinkButton
        variant="primary/medium"
        to={v3BillingPath(organization)}
        onClick={() => setOpen(false)}
      >
        Upgrade
      </LinkButton>
    ) : (
      <Feedback
        button={<Button variant="primary/medium">Request more…</Button>}
        defaultValue="help"
      />
    );

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      {trigger ? <DialogTrigger asChild>{trigger}</DialogTrigger> : null}
      <DialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader>
          <span className="flex items-center gap-2">
            <SlackColorIcon className="size-5" />
            Slack support
          </span>
        </DialogHeader>
        <div className="flex flex-col gap-3 pt-3">
          <Paragraph>{body}</Paragraph>
          {offer === "invite" && (
            // GitHub sign-ups often have a personal or noreply email; the invite can't be redirected once sent.
            <Paragraph variant="small/dimmed">
              Not the right email? <TextLink to={accountPath()}>Change it in your account</TextLink>{" "}
              first.
            </Paragraph>
          )}
          <FormButtons
            confirmButton={confirmButton}
            cancelButton={
              <DialogClose asChild>
                <Button variant="secondary/medium">Cancel</Button>
              </DialogClose>
            }
          />
        </div>
      </DialogContent>
    </Dialog>
  );
}
