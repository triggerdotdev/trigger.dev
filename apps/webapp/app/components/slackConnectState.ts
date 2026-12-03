export type SlackConnectState = {
  /** What to offer: an invite (plan includes Slack support), an upgrade, or nothing at all. */
  offer: "invite" | "upgrade" | undefined;
  /** The org already has its shared channel. */
  connected: boolean;
};

/**
 * Nothing without billing (self-hosted, `support` undefined) or the `hasSlackSupportAccess` flag.
 * A connected org on a plan without Slack support still shows as connected, with no invite.
 */
export function slackConnectState(input: {
  support: "community" | "slack" | undefined;
  hasAccess: boolean;
  connected: boolean;
}): SlackConnectState {
  const { support, hasAccess, connected } = input;
  if (!hasAccess) return { offer: undefined, connected };
  return {
    offer: support === "slack" ? "invite" : support === "community" ? "upgrade" : undefined,
    connected,
  };
}

/** The side menu item's key in the user's hidden items. Per org: dismissing in one org hides it there only. */
export const slackConnectHiddenItemId = (organizationId: string) =>
  `slack-connect:${organizationId}`;
