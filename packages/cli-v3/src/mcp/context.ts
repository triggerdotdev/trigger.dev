import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { tryCatch } from "@trigger.dev/core/utils";
import { ApiClient } from "@trigger.dev/core/v3";
import fs from "node:fs";
import path from "node:path";
import { CliApiClient } from "../apiClient.js";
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
import { createAuthHolder, createProjectLookup } from "./projectLookup.js";
import { createMcpTelemetry, type McpTelemetry } from "./telemetry.js";
import { createTraceCache } from "./traceCache.js";
import { fileURLToPath } from "node:url";

const MCP_CONFIG_DIR = ".trigger";
const MCP_CONFIG_FILE = "mcp.json";

type McpProjectConfig = {
  profile?: string;
};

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
      throw new Error(
        `Could not get the authentication token for the project ${options.projectRef} in the ${options.environment} environment. Please try again.`
      );
    }

    return new ApiClient(cliApiClient.apiURL, jwt.data.token, undefined, {
      additionalHeaders: { "x-trigger-source": "mcp" },
    });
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
    if (options.projectRef) {
      recordResolvedProjectRef(options.projectRef);
      return options.projectRef;
    }

    const projectDir = await this.getProjectDir({ cwd: options.cwd });

    if (!projectDir.ok) {
      throw new Error(projectDir.error);
    }

    const [_, config] = await tryCatch(loadConfig({ cwd: projectDir.cwd }));

    if (
      config?.configFile &&
      typeof config.project === "string" &&
      config.project.startsWith("proj_")
    ) {
      recordResolvedProjectRef(config.project);
      return config.project;
    }

    throw new Error("No project ref found. Please provide a projectRef.");
  }

  public async getProjectDir({ cwd }: { cwd?: string }) {
    // If cwd is a path to the actual trigger.config.ts file, then we should set the cwd to the directory of the file
    let $cwd = cwd ? (path.extname(cwd) !== "" ? path.dirname(cwd) : cwd) : undefined;

    function isRelativePath(filePath: string) {
      return !path.isAbsolute(filePath);
    }

    if (!cwd) {
      if (!this.hasRootsCapability) {
        return {
          ok: false,
          error:
            "The current MCP server does not support the roots capability, so please call the tool again with a projectRef or an absolute path as cwd parameter",
        };
      }

      $cwd = await this.getCwd();
    } else if (isRelativePath(cwd)) {
      if (!this.hasRootsCapability) {
        return {
          ok: false,
          error:
            "The current MCP server does not support the roots capability, so please call the tool again with a projectRef or an absolute path as cwd parameter",
        };
      }

      const resolvedCwd = await this.getCwd();

      if (!resolvedCwd) {
        return {
          ok: false,
          error: "No current working directory found. Please provide a projectRef or a cwd.",
        };
      }

      $cwd = path.resolve(resolvedCwd, cwd);
    }

    if (!$cwd) {
      return {
        ok: false,
        error: "No current working directory found. Please provide a projectRef or a cwd.",
      };
    }

    return {
      ok: true,
      cwd: $cwd,
    };
  }

  public switchProfile(profile: string, projectDir?: string) {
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
