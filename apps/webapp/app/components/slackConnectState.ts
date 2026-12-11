export type SlackConnectState = {
  /**
   * What to offer: an invite (plan includes Slack support), contact us (it does, but the channel was
   * archived, so an invite can't work), an upgrade, or nothing at all.
   */
  offer: "invite" | "contact" | "upgrade" | undefined;
  /** The org already has its shared channel. */
  connected: boolean;
  /** The org's shared channel was archived after its plan lost Slack support. */
  archived: boolean;
};

/**
 * Nothing without billing (self-hosted, `support` undefined) or the `hasSlackSupportAccess` flag.
 * A connected org on a plan without Slack support still shows as connected, with no invite.
 */
export function slackConnectState(input: {
  support: "community" | "slack" | undefined;
  hasAccess: boolean;
  connected: boolean;
  archived: boolean;
}): SlackConnectState {
  const { support, hasAccess, connected, archived } = input;
  if (!hasAccess) return { offer: undefined, connected, archived };
  return {
    offer:
      support === "slack"
        ? archived
          ? "contact"
          : "invite"
        : support === "community"
          ? "upgrade"
          : undefined,
    connected,
    archived,
  };
}
