import type { ActionFunctionArgs } from "@remix-run/server-runtime";
import { json } from "@remix-run/server-runtime";
import type { GetPersonalAccessTokenResponse } from "@trigger.dev/core/v3";
import { GetPersonalAccessTokenRequestSchema } from "@trigger.dev/core/v3";
import { generateErrorMessage } from "zod-error";
import { logger } from "~/services/logger.server";
import {
  AuthorizationCodeRateLimitError,
  checkAuthorizationCodeTokenPollRateLimit,
} from "~/services/authCodeRateLimiter.server";
import {
  CLI_LOGIN_UPGRADE_REQUIRED_MESSAGE,
  getPersonalAccessTokenFromAuthorizationCode,
} from "~/services/personalAccessToken.server";
import { clientSafeErrorMessage } from "~/utils/prismaErrors";

export async function action({ request }: ActionFunctionArgs) {
  logger.info("Getting PersonalAccessToken from AuthorizationCode", { url: request.url });

  // Ensure this is a POST request
  if (request.method.toUpperCase() !== "POST") {
    return json({ error: "Method Not Allowed" }, { status: 405 });
  }

  //There is no authentication on this endpoint, anyone can create an AuthorizationCode.
  //But only a logged in user can create a PersonalAccessToken, so for a user who can't login to the app this will always fail.

  // Now parse the request body
  // A body that isn't JSON fails the schema check (4xx) instead of throwing (500).
  const anyBody = await request.json().catch(() => undefined);
  const body = GetPersonalAccessTokenRequestSchema.safeParse(anyBody);
  if (!body.success) {
    return json({ error: generateErrorMessage(body.error.issues) }, { status: 422 });
  }

  // Per-code rate limit (keyed by the code, not the IP, so the CLI's poll loop
  // isn't broken behind a shared NAT).
  try {
    await checkAuthorizationCodeTokenPollRateLimit(body.data.authorizationCode);
  } catch (error) {
    if (error instanceof AuthorizationCodeRateLimitError) {
      return json(
        { error: "Too many requests, please try again later." },
        { status: 429, headers: { "Retry-After": Math.ceil(error.retryAfter / 1000).toString() } }
      );
    }
    throw error;
  }

  try {
    const personalAccessToken = await getPersonalAccessTokenFromAuthorizationCode(
      body.data.authorizationCode,
      { codeVerifier: body.data.codeVerifier, approvalCode: body.data.approvalCode }
    );

    const responseJson: GetPersonalAccessTokenResponse = {
      token: personalAccessToken.token,
    };
    return json(responseJson);
  } catch (error) {
    if (error instanceof Error) {
      const expected =
        error.message === "Invalid authorization code, or code expired" ||
        error.message === CLI_LOGIN_UPGRADE_REQUIRED_MESSAGE;
      const fields = { url: request.url, error: error.message };
      if (expected) {
        logger.warn("Error getting PersonalAccessToken from AuthorizationCode", fields);
      } else {
        logger.error("Error getting PersonalAccessToken from AuthorizationCode", fields);
      }

      return json({ error: clientSafeErrorMessage(error) }, { status: 400 });
    }

    return json({ error: "Something went wrong" }, { status: 400 });
  }
}
