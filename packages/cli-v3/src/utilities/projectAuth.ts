import { CLOUD_API_URL, CLOUD_WEB_URL } from "../consts.js";
import { readAuthConfigProfile } from "./configFiles.js";
import type { LoginResult, LoginResultOk } from "./session.js";

const personalTokenPrefix = "tr_pat_";
const organizationTokenPrefix = "tr_oat_";
const apiKeyPrefix = "tr_";

export type ProjectAuthorization =
  | LoginResultOk
  | {
      ok: true;
      profile: string;
      dashboardUrl: string;
      auth: {
        apiUrl: string;
        accessToken: string;
        tokenType: "apiKey";
      };
    };

type LoginForProject = (options: {
  embedded: true;
  defaultApiUrl?: string;
  profile: string;
  silent: boolean;
}) => Promise<LoginResult>;

export async function authenticateForProject({
  accessToken,
  apiUrl,
  profile,
  silent,
  login,
}: {
  accessToken?: string;
  apiUrl?: string;
  profile: string;
  silent: boolean;
  login: LoginForProject;
}): Promise<LoginResult | ProjectAuthorization> {
  const authConfig = readAuthConfigProfile(profile);
  const resolvedApiUrl = apiUrl ?? authConfig?.apiUrl ?? CLOUD_API_URL;

  if (!isEnvironmentApiKey(accessToken)) {
    return login({
      embedded: true,
      defaultApiUrl: resolvedApiUrl,
      profile,
      silent,
    });
  }

  return {
    ok: true,
    profile,
    dashboardUrl: dashboardUrlForApiUrl(resolvedApiUrl),
    auth: {
      apiUrl: resolvedApiUrl,
      accessToken,
      tokenType: "apiKey",
    },
  };
}

function isEnvironmentApiKey(accessToken: string | undefined): accessToken is string {
  return (
    !!accessToken &&
    accessToken.startsWith(apiKeyPrefix) &&
    !accessToken.startsWith(personalTokenPrefix) &&
    !accessToken.startsWith(organizationTokenPrefix)
  );
}

/**
 * For commands that act on one project environment: an environment API key in
 * TRIGGER_ACCESS_TOKEN is used directly, anything else goes through the CLI login.
 */
export function authenticateFromEnv(options: {
  apiUrl?: string;
  profile: string;
  silent: boolean;
  login: LoginForProject;
}): Promise<LoginResult | ProjectAuthorization> {
  const accessToken = process.env.TRIGGER_ACCESS_TOKEN;

  if (!isEnvironmentApiKey(accessToken)) {
    return options.login({
      embedded: true,
      defaultApiUrl: options.apiUrl,
      profile: options.profile,
      silent: options.silent,
    });
  }

  return authenticateForProject({
    ...options,
    accessToken,
    apiUrl: process.env.TRIGGER_API_URL ?? options.apiUrl,
  });
}

export function dashboardUrlForApiUrl(apiUrl: string): string {
  if (apiUrl === CLOUD_API_URL) {
    return CLOUD_WEB_URL;
  }

  try {
    const url = new URL(apiUrl);
    if (url.hostname.startsWith("api.") && url.hostname.endsWith(".trigger.dev")) {
      url.hostname = url.hostname.slice(4);
      return url.toString().replace(/\/$/, "");
    }
  } catch {
    throw new Error(
      `Invalid API URL "${apiUrl}". Check your TRIGGER_API_URL environment variable or --api-url flag.`
    );
  }

  return apiUrl;
}

export function userIdForDeploy(authorization: ProjectAuthorization): string | undefined {
  return authorization.auth.tokenType === "personal" && "userId" in authorization
    ? authorization.userId
    : undefined;
}
