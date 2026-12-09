import { ApiClient, type GitMeta } from "@trigger.dev/core/v3";
import { isValidGitBranchName, sanitizeBranchName } from "@trigger.dev/core/v3/utils/gitBranch";
import { CliApiClient } from "../apiClient.js";
import { environmentFromApiKey } from "../deploy/environment.js";
import { readAuthConfigProfile } from "./configFiles.js";
import { knownUserGeneration, rememberUserId } from "./knownUser.js";
import { logger } from "./logger.js";

export type LoginResultOk = {
  ok: true;
  profile: string;
  userId: string;
  email: string;
  dashboardUrl: string;
  auth: {
    apiUrl: string;
    accessToken: string;
    tokenType: "personal" | "organization";
  };
};

/**
 * The API's error code when a CLI login token stopped working after going unused; logging in
 * again fixes it. Must match `CLI_LOGIN_EXPIRED` in @trigger.dev/plugins, which the CLI doesn't
 * depend on.
 */
export const CLI_LOGIN_EXPIRED_CODE = "cli_login_expired";

export type LoginResult =
  | LoginResultOk
  | {
      ok: false;
      error: string;
      errorCode?: string | null;
      auth?: {
        apiUrl: string;
        accessToken: string;
        tokenType: "personal" | "organization";
      };
    };

export async function isLoggedIn(
  profile: string = "default",
  deps: {
    readProfile?: typeof readAuthConfigProfile;
    whoAmI?: (apiUrl: string, accessToken: string) => ReturnType<CliApiClient["whoAmI"]>;
    signal?: AbortSignal;
  } = {}
): Promise<LoginResult> {
  const generation = knownUserGeneration();
  try {
    const config = (deps.readProfile ?? readAuthConfigProfile)(profile);

    if (!config?.accessToken || !config?.apiUrl) {
      return { ok: false as const, error: "You must login first" };
    }

    const userData = await (
      deps.whoAmI ?? ((url, token) => new CliApiClient(url, token).whoAmI(undefined, deps.signal))
    )(config.apiUrl, config.accessToken);

    if (!userData.success) {
      return {
        ok: false as const,
        error: userData.error,
        errorCode: userData.errorCode,
        auth: {
          apiUrl: config.apiUrl,
          accessToken: config.accessToken,
          tokenType: "personal",
        },
      };
    }

    rememberUserId(userData.data.userId, config.apiUrl, generation);

    return {
      ok: true as const,
      profile,
      userId: userData.data.userId,
      email: userData.data.email,
      dashboardUrl: userData.data.dashboardUrl,
      auth: {
        apiUrl: config.apiUrl,
        accessToken: config.accessToken,
        tokenType: "personal",
      },
    };
  } catch (e) {
    return {
      ok: false as const,
      error: e instanceof Error ? e.message : "Unknown error",
    };
  }
}

export type GetEnvOptions = {
  accessToken: string;
  apiUrl: string;
  projectRef: string;
  env: string;
  branch?: string;
  profile: string;
  /** Exchange a PAT or OAT for a short-lived deploy-only key instead of the environment's root key. */
  deployKey?: boolean;
};

export async function getProjectClient(options: GetEnvOptions) {
  logger.debug(
    `Initializing ${options.env} environment for project ${options.projectRef}`,
    options.apiUrl
  );

  const apiKeyEnv = environmentFromApiKey(options.accessToken);
  if (apiKeyEnv && apiKeyEnv !== options.env) {
    logger.error(
      `TRIGGER_ACCESS_TOKEN is a ${apiKeyEnv} API key, but the command targets ${options.env}. Pass --env ${apiKeyEnv}, or use a ${options.env} API key.`
    );
    return;
  }

  const projectEnv =
    options.deployKey && !apiKeyEnv
      ? await new CliApiClient(options.apiUrl, options.accessToken, options.branch).createDeployKey(
          { projectRef: options.projectRef, env: options.env }
        )
      : await new CliApiClient(options.apiUrl, options.accessToken).getProjectEnv({
          projectRef: options.projectRef,
          env: options.env,
        });

  if (!projectEnv.success) {
    if (projectEnv.error === "Project not found") {
      logger.error(
        `Project not found: ${options.projectRef}. Ensure you are using the correct project ref and CLI profile (use --profile). Currently using the "${options.profile}" profile, which points to ${options.apiUrl}`
      );
    } else {
      logger.error(
        `Failed to initialize ${options.env} environment: ${projectEnv.error}. Using project ref ${options.projectRef}`
      );
    }

    return;
  }

  const client = new CliApiClient(projectEnv.data.apiUrl, projectEnv.data.apiKey, options.branch);

  return {
    id: projectEnv.data.projectId,
    name: projectEnv.data.name,
    defaultRuntime: projectEnv.data.defaultRuntime,
    client,
  };
}

/** A core `ApiClient` scoped to the project environment's secret key, for the environment-keyed APIs (runs, etc). */
export async function getProjectEnvApiClient(options: GetEnvOptions) {
  const projectClient = await getProjectClient(options);

  if (!projectClient?.client.accessToken) {
    return;
  }

  return new ApiClient(
    projectClient.client.apiURL,
    projectClient.client.accessToken,
    options.branch
  );
}

/** Credentials for commands whose platform routes accept a PAT or OAT directly. */
export async function projectCommandCredentials(
  options: GetEnvOptions & { tokenType: LoginResultOk["auth"]["tokenType"] | "apiKey" }
) {
  const { accessToken, branch, env, projectRef } = options;
  if (branch !== undefined) {
    if (env !== "dev" && env !== "preview") {
      throw new Error("--branch can only be used with --env dev or preview.");
    }
    const sanitized = sanitizeBranchName(branch);
    if (!sanitized || !isValidGitBranchName(sanitized)) {
      throw new Error(`Invalid branch: ${branch}`);
    }
  } else if (env === "preview") {
    throw new Error("Missing branch for the preview environment.");
  }

  if (options.tokenType === "apiKey") {
    // Older servers validate the key's project and environment here. Send only the presented key.
    const project = await getProjectClient(options);
    if (!project) throw new Error("Failed to get project client");
    return { apiUrl: project.client.apiURL, accessToken };
  }

  return {
    apiUrl: options.apiUrl,
    accessToken,
    additionalHeaders: { "x-trigger-project-ref": projectRef, "x-trigger-environment": env },
  };
}

export type UpsertBranchOptions = {
  accessToken: string;
  apiUrl: string;
  projectRef: string;
  branch: string;
  gitMeta: GitMeta | undefined;
};

export async function upsertBranch(options: UpsertBranchOptions) {
  const apiClient = new CliApiClient(options.apiUrl, options.accessToken);

  const branchEnv = await apiClient.upsertBranch(options.projectRef, {
    env: "preview",
    branch: options.branch,
    git: options.gitMeta,
  });

  if (!branchEnv.success) {
    logger.error(`Failed to upsert branch: ${branchEnv.error}`);
    return;
  }

  return branchEnv.data;
}
