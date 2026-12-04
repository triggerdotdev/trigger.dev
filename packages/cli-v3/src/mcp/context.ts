import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { tryCatch } from "@trigger.dev/core/utils";
import { ApiClient } from "@trigger.dev/core/v3";
import fs from "node:fs";
import path from "node:path";
import { CliApiClient, type RunProject } from "../apiClient.js";
import { loadConfig } from "../config.js";
import { mcpAuth } from "./auth.js";
import {
  hasElicitationCapability,
  hasRootsCapability,
  hasSamplingCapability,
} from "./capabilities.js";
import type { FileLogger } from "./logger.js";
import { rememberUserId } from "../utilities/knownUser.js";
import { adoptProjectProfile } from "./startup.js";
import { recordResolvedProjectRef } from "./callScope.js";
import { kindedError } from "./errorKind.js";
import { createAuthHolder, createProjectLookup } from "./projectLookup.js";
import { createMcpTelemetry, type McpTelemetry } from "./telemetry.js";
import { createTraceCache } from "./traceCache.js";
import { fileURLToPath } from "node:url";

const MCP_CONFIG_DIR = ".trigger";
const MCP_CONFIG_FILE = "mcp.json";

type McpProjectConfig = {
  profile?: string;
};

/**
 * Resolves a configPath against `root` and splits it into the project directory and, when it
 * names a file, that file's name. The filesystem decides; a missing path falls back to its extension.
 */
export function splitConfigPath(configPath: string, root?: string) {
  const fullPath = root ? path.resolve(root, configPath) : configPath;
  let isFile = path.extname(fullPath) !== "";
  try {
    isFile = fs.statSync(fullPath).isFile();
  } catch {}
  return isFile
    ? { dir: path.dirname(fullPath), configFile: path.basename(fullPath) }
    : { dir: fullPath, configFile: undefined };
}

/** The call's projectRef, else the --project-ref flag unless the call names a config path. */
export function explicitProjectRef(
  flagRef: string | undefined,
  options: { projectRef?: string; cwd?: string }
) {
  return options.projectRef ?? (options.cwd ? undefined : flagRef);
}

type RunTargetArgs = {
  projectRef?: string;
  environment?: RunProject["environment"];
  branch?: string;
};

/** The branch as the server reads it: no refs/heads/ prefix, and the root dev branch is none. */
function normalizeBranch(environment: string, branch: string | undefined) {
  const name = branch?.replace(/^refs\/heads\//, "");
  return name && !(environment === "dev" && name === "default") ? name : undefined;
}

/** What a run lookup adds to a call: only what the call left out, and only if it agrees with the rest. */
export function chooseRunTarget(
  explicit: RunTargetArgs,
  found: RunProject | undefined,
  devOnly: boolean | undefined
): RunTargetArgs | undefined {
  if (!found) return undefined;
  if (devOnly && found.environment !== "dev") return undefined;
  if (explicit.projectRef && explicit.projectRef !== found.projectRef) return undefined;
  if (explicit.environment && explicit.environment !== found.environment) return undefined;
  if (
    explicit.branch &&
    normalizeBranch(found.environment, explicit.branch) !==
      normalizeBranch(found.environment, found.branch)
  ) {
    return undefined;
  }
  return {
    projectRef: explicit.projectRef ? undefined : found.projectRef,
    environment: explicit.environment ? undefined : found.environment,
    branch: explicit.branch ? undefined : found.branch,
  };
}

function readMcpProjectConfig(projectDir: string): McpProjectConfig | undefined {
  try {
    const filePath = path.join(projectDir, MCP_CONFIG_DIR, MCP_CONFIG_FILE);
    const content = fs.readFileSync(filePath, "utf-8");
    return JSON.parse(content) as McpProjectConfig;
  } catch {
    return undefined;
  }
}

function writeMcpProjectConfig(projectDir: string, config: McpProjectConfig): void {
  const dir = path.join(projectDir, MCP_CONFIG_DIR);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(path.join(dir, MCP_CONFIG_FILE), JSON.stringify(config, null, 2) + "\n");
}

export type McpContextOptions = {
  projectRef?: string;
  fileLogger?: FileLogger;
  apiUrl?: string;
  profile?: string;
  profileFromFlag?: boolean;
  devOnly?: boolean;
  readonly?: boolean;
  skipTelemetry?: boolean;
};

export class McpContext {
  public readonly server: McpServer;
  public readonly options: McpContextOptions;
  public readonly telemetry: McpTelemetry;
  private _traceCache = createTraceCache();
  private _profileLoaded: Promise<void> | undefined;
  private _resolveProfileLoaded: (() => void) | undefined;
  // Concurrent tool calls share one authentication, so a lapsed login starts a single login
  // flow rather than one per call. Switching profile drops it, so the new profile gets its own.
  private _auth = createAuthHolder();
  private _authInFlight: ReturnType<typeof mcpAuth> | undefined;

  constructor(server: McpServer, options: McpContextOptions) {
    this.server = server;
    this.options = options;
    this.telemetry = createMcpTelemetry(options, {
      lookupProject: createProjectLookup({ resolvedAuth: this._auth.get }),
    });
    this._profileLoaded = new Promise((resolve) => {
      this._resolveProfileLoaded = resolve;
    });
  }

  get traceCache() {
    return this._traceCache;
  }

  get logger() {
    return this.options.fileLogger;
  }

  public async getAuth() {
    // Wait for project profile to be loaded before authenticating
    await this._profileLoaded;
    const authToken = this._auth.begin();
    if (!this._authInFlight) {
      const promise: ReturnType<typeof mcpAuth> = mcpAuth({
        server: this.server,
        defaultApiUrl: this.options.apiUrl,
        profile: this.options.profile,
        context: this,
      }).finally(() => {
        // A login that finishes after a profile switch mustn't clear the new profile's one.
        if (this._authInFlight === promise) {
          this._authInFlight = undefined;
        }
      });
      this._authInFlight = promise;
    }
    const auth = await this._authInFlight;

    if (!auth.ok) {
      throw new Error(auth.error);
    }

    if (this._auth.set(authToken, auth.auth)) rememberUserId(auth.userId, auth.auth.apiUrl);

    return auth;
  }

  public async getCliApiClient(branch?: string) {
    const auth = await this.getAuth();

    return new CliApiClient(auth.auth.apiUrl, auth.auth.accessToken, branch);
  }

  public async getApiClient(options: {
    projectRef: string;
    environment: string;
    scopes: string[];
    branch?: string;
  }) {
    const cliApiClient = await this.getCliApiClient(options.branch);

    const jwt = await cliApiClient.getJWT(options.projectRef, options.environment, {
      claims: {
        scopes: options.scopes,
      },
    });

    if (!jwt.success) {
      if (jwt.statusCode === 401 || jwt.statusCode === 403 || jwt.statusCode === 404) {
        throw kindedError(
          "project_unavailable",
          `The project ${options.projectRef}, its ${options.environment} environment or the branch may not exist, or your role may not allow it. Check the environment and branch, or call list_projects to see the projects you can use. If your login has expired, run "trigger login".`
        );
      }

      throw kindedError(
        "token_failed",
        `Could not get the authentication token for the project ${options.projectRef} in the ${options.environment} environment. This may be temporary, so retry once; if it keeps failing, call list_projects to check the projectRef.`
      );
    }

    return new ApiClient(cliApiClient.apiURL, jwt.data.token, undefined, {
      additionalHeaders: { "x-trigger-source": "mcp" },
    });
  }

  public async getRunTarget(options: RunTargetArgs & { runId: string; configPath?: string }) {
    const explicit = {
      projectRef: explicitProjectRef(this.options.projectRef, {
        projectRef: options.projectRef,
        cwd: options.configPath,
      }),
      environment: options.environment,
      branch: options.branch,
    };
    const canHaveBranch = explicit.environment !== "staging" && explicit.environment !== "prod";
    if (explicit.projectRef && explicit.environment && (explicit.branch || !canHaveBranch)) {
      return undefined;
    }

    const found = await (await this.getCliApiClient()).getRunProject(options.runId);
    const target = chooseRunTarget(explicit, found, this.options.devOnly);
    if (target?.projectRef) recordResolvedProjectRef(target.projectRef);
    return target;
  }

  public async getCwd() {
    if (!this.hasRootsCapability) {
      return undefined;
    }

    const response = await this.server.server.listRoots();

    if (response.roots.length >= 1) {
      return response.roots[0]?.uri ? fileURLToPath(response.roots[0].uri) : undefined;
    }

    return undefined;
  }

  public async getProjectRef(options: { projectRef?: string; cwd?: string }) {
    const explicitRef = explicitProjectRef(this.options.projectRef, options);

    if (explicitRef) {
      recordResolvedProjectRef(explicitRef);
      return explicitRef;
    }

    const projectDir = await this.getProjectDir({ cwd: options.cwd });

    if (!projectDir.ok) {
      throw kindedError(
        "missing_project",
        `${projectDir.error ?? ""} Or call list_projects and pass a projectRef.`
      );
    }

    const [_, config] = await tryCatch(
      loadConfig({ cwd: projectDir.cwd, configFile: projectDir.configFile, warn: false })
    );

    if (
      config?.configFile &&
      typeof config.project === "string" &&
      config.project.startsWith("proj_")
    ) {
      recordResolvedProjectRef(config.project);
      return config.project;
    }

    throw kindedError(
      "missing_project",
      "No project ref found. Call list_projects to see the projects you can use, then call the tool again with a projectRef."
    );
  }

  public async getProjectDir({ cwd }: { cwd?: string }) {
    let split = cwd && !isRelativePath(cwd) ? splitConfigPath(cwd) : undefined;
    let $cwd = split?.dir;

    function isRelativePath(filePath: string) {
      return !path.isAbsolute(filePath);
    }

    if (!cwd) {
      if (!this.hasRootsCapability) {
        return {
          ok: false,
          error:
            "The server could not find the project directory because the client does not support roots. Call the tool again with configPath set to the absolute path of the project directory or its trigger config file.",
        };
      }

      $cwd = await this.getCwd();
    } else if (isRelativePath(cwd)) {
      if (!this.hasRootsCapability) {
        return {
          ok: false,
          error:
            "The server could not find the project directory because the client does not support roots. Call the tool again with configPath set to the absolute path of the project directory or its trigger config file.",
        };
      }

      const resolvedCwd = await this.getCwd();

      if (!resolvedCwd) {
        return {
          ok: false,
          error:
            "The server could not find the project directory. Call the tool again with configPath set to the absolute path of the project directory or its trigger config file.",
        };
      }

      split = splitConfigPath(cwd, resolvedCwd);
      $cwd = split.dir;
    }

    if (!$cwd) {
      return {
        ok: false,
        error:
          "The server could not find the project directory. Call the tool again with configPath set to the absolute path of the project directory or its trigger config file.",
      };
    }

    return {
      ok: true,
      cwd: $cwd,
      configFile: split?.configFile,
    };
  }

  public switchProfile(profile: string, projectDir?: string) {
    if (this.options.profileFromFlag) return;
    this.options.profile = profile;
    this._authInFlight = undefined;
    this._auth.clear();
    this._traceCache = createTraceCache();
    this.telemetry.reset();

    // Persist to project-scoped config if we can resolve the project dir
    if (projectDir) {
      try {
        const existing = readMcpProjectConfig(projectDir) ?? {};
        writeMcpProjectConfig(projectDir, { ...existing, profile });
      } catch {
        // Non-fatal — profile still switched in memory
      }
    }
  }

  /**
   * Load the persisted profile from the project-scoped .trigger/mcp.json.
   * Overrides the default global profile with the project-scoped one, but not an explicit --profile.
   * Must be called once after initialization — tools wait for this before authenticating.
   */
  public async loadProjectProfile() {
    try {
      const cwd = await this.getCwd();
      if (!cwd) return;

      const config = readMcpProjectConfig(cwd);
      if (adoptProjectProfile(this.options, config?.profile, () => this.telemetry.reset())) {
        this.logger?.log("Loaded project profile", { profile: config?.profile, cwd });
      }
    } finally {
      this._resolveProfileLoaded?.();
    }
  }

  public async getDashboardUrl(path: string) {
    const auth = await this.getAuth();
    return `${auth.dashboardUrl}${path}`;
  }

  public get hasRootsCapability() {
    return hasRootsCapability(this.server);
  }

  public get hasSamplingCapability() {
    return hasSamplingCapability(this.server);
  }

  public get hasElicitationCapability() {
    return hasElicitationCapability(this.server);
  }
}
