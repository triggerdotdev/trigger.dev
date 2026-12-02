import { env } from "~/env.server";
import { remoteMcpOpen, userHasRemoteMcp } from "~/v3/canUseRemoteMcp.server";

export type OAuthAvailability = {
  mcpServerEnabled: boolean;
  remoteMcpOpen: () => boolean;
  userHasRemoteMcp: (userId: string) => Promise<boolean>;
};

export const oauthAvailability: OAuthAvailability = {
  mcpServerEnabled: env.MCP_SERVER_ENABLED,
  remoteMcpOpen: () => remoteMcpOpen(),
  userHasRemoteMcp: (userId) => userHasRemoteMcp(userId),
};

export function oauthClosed(availability: OAuthAvailability): boolean {
  return !availability.mcpServerEnabled || !availability.remoteMcpOpen();
}

export function oauthNotFound(): Response {
  return new Response(null, { status: 404 });
}
