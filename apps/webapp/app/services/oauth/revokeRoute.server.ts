import { json, type ActionFunctionArgs } from "@remix-run/server-runtime";
import {
  oauthClosed,
  oauthNotFound,
  type OAuthAvailability,
} from "~/services/oauth/availability.server";
import { checkOAuthIpRateLimit } from "~/services/oauth/rateLimit.server";
import { revokeToken } from "~/services/oauth/token.server";
import { noteOAuthClientRequest } from "~/services/auditLogs/auditContext.server";

export async function revokeAction(
  { request }: ActionFunctionArgs,
  availability: OAuthAvailability
) {
  if (oauthClosed(availability)) {
    return oauthNotFound();
  }

  if (request.method.toUpperCase() !== "POST") {
    return new Response(null, { status: 405 });
  }

  const retryAfter = await checkOAuthIpRateLimit("revoke", request);
  if (retryAfter !== null) {
    return json(
      { error: "too_many_requests" },
      { status: 429, headers: { "Retry-After": retryAfter.toString() } }
    );
  }

  noteOAuthClientRequest(request);
  await revokeToken(new URLSearchParams(await request.text()));
  return new Response(null, { status: 200 });
}
