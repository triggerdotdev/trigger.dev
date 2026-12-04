import { json } from "@remix-run/server-runtime";
import {
  oauthClosed,
  oauthNotFound,
  type OAuthAvailability,
} from "~/services/oauth/availability.server";
import { authorizationServerMetadata } from "~/services/oauth/metadata.server";

export function metadataLoader(availability: OAuthAvailability) {
  if (oauthClosed(availability)) {
    return oauthNotFound();
  }

  return json(authorizationServerMetadata(), {
    headers: { "Cache-Control": "no-cache", "Access-Control-Allow-Origin": "*" },
  });
}
