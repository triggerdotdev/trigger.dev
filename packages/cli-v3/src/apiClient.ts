import type {
  CreateArtifactRequestBody,
  CreateBackgroundWorkerRequestBody,
  DevDequeueRequestBody,
  DevDisconnectRequestBody,
  FailDeploymentRequestBody,
  FinalizeDeploymentRequestBody,
  ImportEnvironmentVariablesRequestBody,
  InitializeDeploymentRequestBody,
  SetSecretProxyVariableRequestBody,
  ReportBuildEnvironmentVariablesRequestBody,
  StartDeploymentIndexingRequestBody,
  TriggerTaskRequestBody,
  UpsertBranchRequestBody,
  WorkersCreateRequestBody,
  CompleteProfileRequestBody,
  CreateOrgRequestBody,
  CreateProjectRequestBody,
  GetJWTRequestBody,
  CreateAuthorizationCodeRequest,
} from "@trigger.dev/core/v3";
import {
  ActivateFreePlanResponseBody,
  CompleteProfileResponseBody,
  CreateAuthorizationCodeResponseSchema,
  CreateArtifactResponseBody,
  CreateBackgroundWorkerResponse,
  DEV_RUN_TOKENS_HEADER,
  DevConfigResponseBody,
  DevDequeueResponseBody,
  DevDisconnectResponseBody,
  DevWorkerSessionResponse,
  EnvironmentVariableResponseBody,
  FailDeploymentResponseBody,
  GetDeploymentBuildEnvVarsResponseBody,
  GetDeploymentResponseBody,
  GetEnvironmentVariablesResponseBody,
  GetLatestDeploymentResponseBody,
  GetPersonalAccessTokenResponseSchema,
  GetProjectEnvResponse,
  GetDeploySettingsResponseBody,
  GetProjectResponseBody,
  GetProjectRuntimesResponseBody,
  GetProjectsResponseBody,
  InitializeDeploymentResponseBody,
  PromoteDeploymentResponseBody,
  StartDeploymentIndexingResponseBody,
  TriggerTaskResponse,
  UpsertBranchResponseBody,
  WhoAmIResponseSchema,
  WorkersCreateResponseBody,
  WorkersListResponseBody,
  CreateOrgResponseBody,
  GetOrgsResponseBody,
  GetWorkerByTagResponse,
  GetJWTResponse,
  ApiBranchListResponseBody,
  GenerateRegistryCredentialsResponseBody,
  RemoteBuildProviderStatusResponseBody,
  encodeTaskIdForPath,
} from "@trigger.dev/core/v3";
import {
  ReportViewModelSchema,
  type ReportFormat,
  type ReportViewModel,
} from "@trigger.dev/core/v3/schemas";
import type {
  WorkloadDebugLogRequestBody,
  WorkloadHeartbeatRequestBody,
  WorkloadRunAttemptCompleteRequestBody,
  WorkloadRunAttemptStartRequestBody,
} from "@trigger.dev/core/v3/workers";
import {
  WorkloadHeartbeatResponseBody,
  WorkloadRunAttemptCompleteResponseBody,
  WorkloadRunAttemptStartResponseBody,
  WorkloadRunLatestSnapshotResponseBody,
} from "@trigger.dev/core/v3/workers";
import type { ApiResult } from "@trigger.dev/core/v3/zodfetch";
import { wrapZodFetch, zodfetchSSE } from "@trigger.dev/core/v3/zodfetch";
import { EventSource } from "eventsource";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { logger } from "./utilities/logger.js";
import { VERSION } from "./version.js";

const DEV_WORKER_KEY_VISIBILITY_RETRY_DELAYS_MS = [100, 250, 500, 1_000];

const MintUserActorTokenResponseSchema = z.object({
  token: z.string(),
  expiresInSeconds: z.number(),
});

const CliPlatformNotificationResponseSchema = z.object({
  notification: z
    .object({
      id: z.string(),
      payload: z.object({
        version: z.string(),
        data: z.object({
          type: z.enum(["info", "warn", "error", "success"]),
          title: z.string(),
          description: z.string(),
          actionLabel: z.string().optional(),
          actionUrl: z.string().optional(),
          discovery: z
            .object({
              filePatterns: z.array(z.string()),
              contentPattern: z.string().optional(),
              matchBehavior: z.enum(["show-if-found", "show-if-not-found"]),
            })
            .optional(),
        }),
      }),
      showCount: z.number(),
      firstSeenAt: z.string(),
    })
    .nullable(),
});

const MarkProjectInitializedResponseBody = z.object({
  id: z.string(),
  initializedAt: z.string().nullable(),
});

const RenameProjectResponseBody = z.object({
  id: z.string(),
  name: z.string(),
});

const AlertCapabilityParamSchema = z.object({
  key: z.string(),
  label: z.string(),
  unit: z.string().optional(),
  default: z.number(),
  min: z.number().optional(),
  max: z.number().optional(),
});

const AlertCapabilitySchema = z
  .object({
    key: z.string(),
    area: z.string(),
    signal: z.string(),
    title: z.string(),
    unit: z.string().optional(),
    allowedKinds: z.array(z.string()),
    allowedScopes: z.array(z.string()),
    curated: z.boolean(),
    binding: z.object({ params: z.array(AlertCapabilityParamSchema).optional() }).optional(),
  })
  .transform(({ binding, ...capability }) => ({ ...capability, params: binding?.params }));

export const ListAlertCapabilitiesResponseBody = z.object({
  capabilities: z.array(AlertCapabilitySchema),
});

export const AlertSchema = z.object({
  id: z.string(),
  environmentId: z.string(),
  capabilityKey: z.string(),
  params: z.record(z.string(), z.unknown()),
  condition: z.record(z.string(), z.unknown()),
  lifecycle: z.enum(["active", "completed", "expired", "stopped"]),
  attention: z.enum(["clear", "needs_attention"]),
  name: z.string().nullable(),
  notifiers: z.array(z.record(z.string(), z.unknown())),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

const AlertEventSchema = z.object({
  id: z.string(),
  alertId: z.string(),
  type: z.string(),
  at: z.coerce.date(),
  facts: z.record(z.string(), z.unknown()),
});

const ListAlertsResponseBody = z.object({
  alerts: z.array(AlertSchema),
});

const CreateAlertResponseBody = z.object({
  alert: AlertSchema,
});

const GetAlertResponseBody = z.object({
  alert: AlertSchema,
  environmentType: z.string().optional(),
  events: z.array(AlertEventSchema),
});

const AlertActionResponseBody = z.object({
  alert: AlertSchema,
  event: AlertEventSchema,
});

export type CreateMonitoringAlertRequestBody = {
  capabilityKey: string;
  environment: "dev" | "staging" | "prod" | "preview";
  branch?: string;
  params: Record<string, unknown>;
  condition: Record<string, unknown>;
  behavior: { expiresAt?: string };
  notifiers: Array<Record<string, unknown>>;
  name?: string;
  query?: string;
  signal?: { mode: "threshold" | "absence" | "match"; measure?: string };
};

const RunProjectResponse = z.object({
  projectRef: z.string().regex(/^proj_[A-Za-z0-9_]+$/),
  environment: z.enum(["dev", "staging", "prod", "preview"]),
  branch: z
    .string()
    .max(255)
    .regex(/^[^\x00-\x1f\x7f]*$/)
    .optional(),
});

export type RunProject = z.output<typeof RunProjectResponse>;

export class CliApiClient {
  private engineURL: string;
  private source: "cli" | "mcp";
  #accessToken?: string;

  constructor(
    public readonly apiURL: string,
    accessToken?: string,
    public readonly branch?: string,
    private readonly options?: {
      source?: "cli" | "mcp";
      additionalHeaders?: Record<string, string>;
    }
  ) {
    this.apiURL = apiURL.replace(/\/$/, "");
    this.engineURL = this.apiURL;
    this.source = options?.source ?? "cli";
    this.#accessToken = accessToken;
  }

  get accessToken() {
    return this.#accessToken;
  }

  setAccessToken(accessToken: string) {
    this.#accessToken = accessToken;
  }

  async createAuthorizationCode(body: CreateAuthorizationCodeRequest) {
    return wrapZodFetch(
      CreateAuthorizationCodeResponseSchema,
      `${this.apiURL}/api/v1/authorization-code`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }
    );
  }

  async getPersonalAccessToken(
    authorizationCode: string,
    proof?: { codeVerifier?: string; approvalCode?: string }
  ) {
    return wrapZodFetch(GetPersonalAccessTokenResponseSchema, `${this.apiURL}/api/v1/token`, {
      method: "POST",
      body: JSON.stringify({
        authorizationCode,
        ...proof,
      }),
    });
  }

  async whoAmI(projectRef?: string, signal?: AbortSignal) {
    if (!this.accessToken) {
      throw new Error("whoAmI: No access token");
    }

    const url = new URL("/api/v2/whoami", this.apiURL);

    if (projectRef) {
      url.searchParams.append("projectRef", projectRef);
    }

    return wrapZodFetch(
      WhoAmIResponseSchema,
      url.href,
      {
        headers: {
          Authorization: `Bearer ${this.accessToken}`,
          "Content-Type": "application/json",
        },
        signal,
      },
      signal ? { retry: { maxAttempts: 1 } } : undefined
    );
  }

  async retrieveExternals() {
    return wrapZodFetch(
      z.object({ externals: z.array(z.string()) }),
      `https://jsonhero.io/j/GU7CwoDOL40k.json`,
      {
        headers: {
          "Content-Type": "application/json",
        },
      }
    );
  }

  async getProject(projectRef: string) {
    if (!this.accessToken) {
      throw new Error("getProject: No access token");
    }

    return wrapZodFetch(GetProjectResponseBody, `${this.apiURL}/api/v1/projects/${projectRef}`, {
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        "Content-Type": "application/json",
      },
    });
  }

  async markProjectInitialized(projectRef: string) {
    if (!this.accessToken) {
      throw new Error("markProjectInitialized: No access token");
    }

    return wrapZodFetch(
      MarkProjectInitializedResponseBody,
      `${this.apiURL}/api/v1/projects/${projectRef}/init`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.accessToken}`,
          "Content-Type": "application/json",
        },
      }
    );
  }

  async getProjects() {
    if (!this.accessToken) {
      throw new Error("getProjects: No access token");
    }

    return wrapZodFetch(GetProjectsResponseBody, `${this.apiURL}/api/v1/projects`, {
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        "Content-Type": "application/json",
      },
    });
  }

  async getProjectRuntimes() {
    if (!this.accessToken) {
      throw new Error("getProjectRuntimes: No access token");
    }

    return wrapZodFetch(GetProjectRuntimesResponseBody, `${this.apiURL}/api/v1/projects/runtimes`, {
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        "Content-Type": "application/json",
      },
    });
  }

  async getOrgs() {
    if (!this.accessToken) {
      throw new Error("getOrgs: No access token");
    }

    return wrapZodFetch(GetOrgsResponseBody, `${this.apiURL}/api/v1/orgs`, {
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        "Content-Type": "application/json",
      },
    });
  }

  async createOrg(body: CreateOrgRequestBody) {
    if (!this.accessToken) {
      throw new Error("createOrg: No access token");
    }

    return wrapZodFetch(CreateOrgResponseBody, `${this.apiURL}/api/v1/orgs`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
  }

  async completeProfile(body: CompleteProfileRequestBody) {
    if (!this.accessToken) {
      throw new Error("completeProfile: No access token");
    }

    return wrapZodFetch(CompleteProfileResponseBody, `${this.apiURL}/api/v1/profile/complete`, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(body),
    });
  }

  async activateFreePlan(orgParam: string) {
    if (!this.accessToken) {
      throw new Error("activateFreePlan: No access token");
    }

    return wrapZodFetch(
      ActivateFreePlanResponseBody,
      `${this.apiURL}/api/v1/orgs/${orgParam}/activate-free-plan`,
      {
        method: "POST",
        headers: this.getHeaders(),
      }
    );
  }

  async createProject(orgParam: string, body: CreateProjectRequestBody) {
    if (!this.accessToken) {
      throw new Error("createProject: No access token");
    }

    return wrapZodFetch(GetProjectResponseBody, `${this.apiURL}/api/v1/orgs/${orgParam}/projects`, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(body),
    });
  }

  async renameProject(projectRef: string, body: { name: string }) {
    if (!this.accessToken) {
      throw new Error("renameProject: No access token");
    }

    return wrapZodFetch(RenameProjectResponseBody, `${this.apiURL}/api/v1/projects/${projectRef}`, {
      method: "PATCH",
      headers: this.getHeaders(),
      body: JSON.stringify(body),
    });
  }

  async getWorkerByTag(projectRef: string, envName: string, tagName: string = "current") {
    if (!this.accessToken) {
      throw new Error("getWorkerByTag: No access token");
    }

    return wrapZodFetch(
      GetWorkerByTagResponse,
      `${this.apiURL}/api/v1/projects/${projectRef}/${envName}/workers/${tagName}`,
      {
        headers: this.getHeaders(),
      }
    );
  }

  async mintUserActorToken(body?: { cap?: string[]; client?: string; ttlSeconds?: number }) {
    if (!this.accessToken) {
      throw new Error("mintUserActorToken: No access token");
    }

    return wrapZodFetch(
      MintUserActorTokenResponseSchema,
      `${this.apiURL}/api/v1/auth/user-actor-token`,
      {
        method: "POST",
        headers: this.getHeaders(),
        body: JSON.stringify(body ?? {}),
      }
    );
  }

  async getJWT(projectRef: string, envName: string, body: GetJWTRequestBody) {
    if (!this.accessToken) {
      throw new Error("getJWT: No access token");
    }

    return wrapZodFetch(
      GetJWTResponse,
      `${this.apiURL}/api/v1/projects/${projectRef}/${envName}/jwt`,
      {
        method: "POST",
        headers: this.getHeaders(),
        body: JSON.stringify(body),
      }
    );
  }

  /** The project and environment of a run, or undefined on any failure or an unknown run. */
  async getRunProject(runId: string): Promise<RunProject | undefined> {
    if (!this.accessToken) return undefined;

    try {
      const response = await fetch(
        `${this.apiURL}/api/v1/runs/${encodeURIComponent(runId)}/project`,
        { headers: this.getHeaders(), signal: AbortSignal.timeout(3000) }
      );
      if (!response.ok) return undefined;
      const parsed = RunProjectResponse.safeParse(await response.json());
      return parsed.success ? parsed.data : undefined;
    } catch {
      return undefined;
    }
  }

  async getDevStatus(projectRef: string) {
    if (!this.accessToken) {
      throw new Error("getDevStatus: No access token");
    }

    return wrapZodFetch(
      z.object({ isConnected: z.boolean() }),
      `${this.apiURL}/api/v1/projects/${projectRef}/dev-status`,
      {
        headers: this.getHeaders(),
      }
    );
  }

  async createBackgroundWorker(projectRef: string, body: CreateBackgroundWorkerRequestBody) {
    if (!this.accessToken) {
      throw new Error("createBackgroundWorker: No access token");
    }

    return wrapZodFetch(
      CreateBackgroundWorkerResponse,
      `${this.apiURL}/api/v1/projects/${projectRef}/background-workers`,
      {
        method: "POST",
        headers: this.getHeaders(),
        body: JSON.stringify(body),
      }
    );
  }

  async createDevWorkerSession(projectRef: string, branch?: string) {
    return wrapZodFetch(
      DevWorkerSessionResponse,
      `${this.apiURL}/api/v1/projects/${encodeURIComponent(projectRef)}/dev-worker-session`,
      {
        method: "POST",
        headers: { ...this.getHeaders(), ...(branch ? { "x-trigger-branch": branch } : {}) },
        signal: AbortSignal.timeout(15_000),
      },
      { retry: { maxAttempts: 1 } }
    );
  }

  async getProjectEnv({ projectRef, env }: { projectRef: string; env: string }) {
    if (!this.accessToken) {
      throw new Error("getProjectDevEnv: No access token");
    }

    return wrapZodFetch(
      GetProjectEnvResponse,
      `${this.apiURL}/api/v1/projects/${projectRef}/${env}`,
      {
        headers: {
          Authorization: `Bearer ${this.accessToken}`,
          "Content-Type": "application/json",
        },
      }
    );
  }

  /** Exchanges a PAT or OAT for a short-lived deploy-only key for the environment or branch. */
  async createDeployKey({ projectRef, env }: { projectRef: string; env: string }) {
    if (!this.accessToken) {
      throw new Error("createDeployKey: No access token");
    }

    return wrapZodFetch(
      GetProjectEnvResponse,
      `${this.apiURL}/api/v1/projects/${projectRef}/${env}/deploy-key`,
      { method: "POST", headers: this.getHeaders() }
    );
  }

  async upsertBranch(projectRef: string, body: UpsertBranchRequestBody) {
    if (!this.accessToken) {
      throw new Error("upsertBranch: No access token");
    }

    return wrapZodFetch(
      UpsertBranchResponseBody,
      `${this.apiURL}/api/v1/projects/${projectRef}/branches`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      }
    );
  }

  async archiveBranch(projectRef: string, env: UpsertBranchRequestBody["env"], branch: string) {
    if (!this.accessToken) {
      throw new Error("archiveBranch: No access token");
    }

    return wrapZodFetch(
      z.object({ branch: z.object({ id: z.string() }) }),
      `${this.apiURL}/api/v1/projects/${projectRef}/branches/archive`,
      {
        method: "POST",
        headers: this.getHeaders(),
        body: JSON.stringify({ env, branch }),
      }
    );
  }

  async listBranches(projectRef: string, env: UpsertBranchRequestBody["env"] = "preview") {
    if (!this.accessToken) {
      throw new Error("listBranches: No access token");
    }

    return wrapZodFetch(
      ApiBranchListResponseBody,
      `${this.apiURL}/api/v1/projects/${projectRef}/branches?env=${env}`,
      {
        headers: this.getHeaders(),
      }
    );
  }

  async getEnvironmentVariables(projectRef: string) {
    if (!this.accessToken) {
      throw new Error("getEnvironmentVariables: No access token");
    }

    return wrapZodFetch(
      GetEnvironmentVariablesResponseBody,
      `${this.apiURL}/api/v1/projects/${projectRef}/envvars`,
      {
        headers: this.getHeaders(),
      }
    );
  }

  async getBuildEnvironmentVariables(projectRef: string) {
    if (!this.accessToken) {
      throw new Error("getBuildEnvironmentVariables: No access token");
    }

    const result = await wrapZodFetch(
      GetEnvironmentVariablesResponseBody,
      `${this.apiURL}/api/v1/projects/${projectRef}/build-envvars`,
      {
        headers: this.getHeaders(),
      }
    );

    // Servers without the route answer from /projects/{ref}/{env}; the two 404 texts are this route's own
    if (
      !result.success &&
      ((result.statusCode === 404 &&
        result.error !== "Project not found" &&
        result.error !== "Environment not found") ||
        (result.statusCode === 400 && result.error === "Invalid Params") ||
        (result.statusCode === 401 && result.error === "Invalid or Missing Access Token"))
    ) {
      logger.debug("The server has no build variables endpoint, reading /envvars instead", {
        statusCode: result.statusCode,
        error: result.error,
      });

      return this.getEnvironmentVariables(projectRef);
    }

    return result;
  }

  /**
   * `format: "json"` returns a `ReportViewModel`; "markdown" (default) and "ansi" return a rendered
   * string. `period` is a shorthand like "1h" or "7d", capped at 90d. Seconds are not accepted.
   */
  async getReport(
    key: string,
    options: { period?: string; format: "json" }
  ): Promise<ReportViewModel>;
  async getReport(
    key: string,
    options?: { period?: string; format?: "markdown" | "ansi" }
  ): Promise<string>;
  async getReport(
    key: string,
    options?: { period?: string; format?: ReportFormat }
  ): Promise<string | ReportViewModel> {
    if (!this.accessToken) {
      throw new Error("getReport: No access token");
    }

    const searchParams = new URLSearchParams({ format: options?.format ?? "markdown" });
    if (options?.period) {
      searchParams.set("period", options.period);
    }

    const response = await fetch(
      `${this.apiURL}/api/v1/reports/${encodeURIComponent(key)}?${searchParams.toString()}`,
      {
        method: "GET",
        headers: this.getHeaders(),
      }
    );

    if (!response.ok) {
      let bodySnippet = "";
      try {
        const text = (await response.text()).trim();
        bodySnippet = text.length > 500 ? `${text.slice(0, 500)}…` : text;
      } catch {
        // best-effort; ignore
      }
      throw new Error(
        `Failed to fetch report "${key}": ${response.status} ${response.statusText}${
          bodySnippet ? ` — ${bodySnippet}` : ""
        }`
      );
    }

    if (options?.format === "json") {
      return ReportViewModelSchema.parse(await response.json());
    }

    return response.text();
  }

  async importEnvVars(
    projectRef: string,
    slug: string,
    params: ImportEnvironmentVariablesRequestBody
  ) {
    if (!this.accessToken) {
      throw new Error("importEnvVars: No access token");
    }

    return wrapZodFetch(
      EnvironmentVariableResponseBody,
      `${this.apiURL}/api/v1/projects/${projectRef}/envvars/${slug}/import`,
      {
        method: "POST",
        headers: this.getHeaders(),
        body: JSON.stringify(params),
      }
    );
  }

  /** Needs a personal access token: the API refuses environment API keys for this. */
  async setSecretProxyVariable(
    projectRef: string,
    slug: string,
    name: string,
    body: SetSecretProxyVariableRequestBody
  ) {
    if (!this.accessToken) {
      throw new Error("setSecretProxyVariable: No access token");
    }

    return wrapZodFetch(
      EnvironmentVariableResponseBody,
      `${this.apiURL}/api/v1/projects/${projectRef}/envvars/${slug}/${encodeURIComponent(
        name
      )}/secret-proxy`,
      {
        method: "PUT",
        headers: this.getHeaders(),
        body: JSON.stringify(body),
      },
      { retry: { maxAttempts: 1 } }
    );
  }

  async getDeploySettings(projectRef: string, env: string, signal?: AbortSignal) {
    return wrapZodFetch(
      GetDeploySettingsResponseBody,
      `${this.apiURL}/api/v1/projects/${projectRef}/${env}/deploy-settings`,
      {
        method: "GET",
        headers: this.getHeaders(),
        signal,
      },
      { retry: { maxAttempts: 1 } }
    );
  }

  async getRemoteBuildProviderStatus() {
    return wrapZodFetch(
      RemoteBuildProviderStatusResponseBody,
      `${this.apiURL}/api/v1/remote-build-provider-status`,
      {
        method: "GET",
        headers: {
          ...this.getHeaders(),
          // probably a good idea to add this to the other requests too
          "x-trigger-cli-version": VERSION,
        },
      }
    );
  }

  async generateRegistryCredentials(deploymentId: string) {
    if (!this.accessToken) {
      throw new Error("generateRegistryCredentials: No access token");
    }

    return wrapZodFetch(
      GenerateRegistryCredentialsResponseBody,
      `${this.apiURL}/api/v1/deployments/${deploymentId}/generate-registry-credentials`,
      {
        method: "POST",
        headers: this.getHeaders(),
        body: "{}",
      }
    );
  }

  async createArtifact(body: CreateArtifactRequestBody) {
    if (!this.accessToken) {
      throw new Error("createArtifact: No access token");
    }

    return wrapZodFetch(CreateArtifactResponseBody, `${this.apiURL}/api/v1/artifacts`, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(body),
    });
  }

  async initializeDeployment(body: InitializeDeploymentRequestBody) {
    if (!this.accessToken) {
      throw new Error("initializeDeployment: No access token");
    }

    return wrapZodFetch(InitializeDeploymentResponseBody, `${this.apiURL}/api/v1/deployments`, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(body),
    });
  }

  async createDeploymentBackgroundWorker(
    deploymentId: string,
    body: CreateBackgroundWorkerRequestBody
  ) {
    if (!this.accessToken) {
      throw new Error("createDeploymentBackgroundWorker: No access token");
    }

    return wrapZodFetch(
      CreateBackgroundWorkerResponse,
      `${this.apiURL}/api/v1/deployments/${deploymentId}/background-workers`,
      {
        method: "POST",
        headers: this.getHeaders(),
        body: JSON.stringify(body),
      }
    );
  }

  async failDeployment(id: string, body: FailDeploymentRequestBody) {
    if (!this.accessToken) {
      throw new Error("failDeployment: No access token");
    }

    return wrapZodFetch(
      FailDeploymentResponseBody,
      `${this.apiURL}/api/v1/deployments/${id}/fail`,
      {
        method: "POST",
        headers: this.getHeaders(),
        body: JSON.stringify(body),
      }
    );
  }

  async reportBuildEnvironmentVariables(
    id: string,
    body: ReportBuildEnvironmentVariablesRequestBody,
    timeoutMs = 10_000
  ) {
    if (!this.accessToken) {
      throw new Error("reportBuildEnvironmentVariables: No access token");
    }

    return wrapZodFetch(
      z.object({ success: z.boolean() }),
      `${this.apiURL}/api/v1/deployments/${id}/build-env-var-report`,
      {
        method: "POST",
        headers: this.getHeaders(),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      },
      // One retry: a 5xx here is a lock wait or a rare deadlock with a bulk edit
      { retry: { maxAttempts: 2, minTimeoutInMs: 500, maxTimeoutInMs: 2000, factor: 2 } }
    );
  }

  async finalizeDeployment(
    id: string,
    body: FinalizeDeploymentRequestBody,
    onLog?: (message: string) => void
  ): Promise<ApiResult<FailDeploymentResponseBody>> {
    if (!this.accessToken) {
      throw new Error("finalizeDeployment: No access token");
    }

    let resolvePromise: (value: ApiResult<FailDeploymentResponseBody>) => void;

    const promise = new Promise<ApiResult<FailDeploymentResponseBody>>((resolve) => {
      resolvePromise = resolve;
    });

    const source = zodfetchSSE({
      url: `${this.apiURL}/api/v3/deployments/${id}/finalize`,
      request: {
        method: "POST",
        headers: this.getHeaders(),
        body: JSON.stringify(body),
      },
      messages: {
        error: z.object({ error: z.string() }),
        log: z.object({ message: z.string() }),
        complete: FailDeploymentResponseBody,
      },
    });

    source.onConnectionError((error) => {
      let message = error.message ?? "Unknown error";

      if (error.code !== undefined) {
        message = `HTTP ${error.code} ${message}`;
      }

      resolvePromise({
        success: false,
        error: message,
      });
    });

    source.onMessage("complete", (message) => {
      resolvePromise({
        success: true,
        data: message,
      });
    });

    source.onMessage("error", ({ error }) => {
      resolvePromise({
        success: false,
        error,
      });
    });

    if (onLog) {
      source.onMessage("log", ({ message }) => {
        onLog(message);
      });
    }

    const result = await promise;

    source.stop();

    return result;
  }

  async promoteDeployment(version: string) {
    if (!this.accessToken) {
      throw new Error("promoteDeployment: No access token");
    }

    return wrapZodFetch(
      PromoteDeploymentResponseBody,
      `${this.apiURL}/api/v1/deployments/${version}/promote`,
      {
        method: "POST",
        headers: this.getHeaders(),
      }
    );
  }

  async startDeploymentIndexing(deploymentId: string, body: StartDeploymentIndexingRequestBody) {
    if (!this.accessToken) {
      throw new Error("startDeploymentIndexing: No access token");
    }

    return wrapZodFetch(
      StartDeploymentIndexingResponseBody,
      `${this.apiURL}/api/v1/deployments/${deploymentId}/start-indexing`,
      {
        method: "POST",
        headers: this.getHeaders(),
        body: JSON.stringify(body),
      }
    );
  }

  async getDeployment(deploymentId: string) {
    if (!this.accessToken) {
      throw new Error("getDeployment: No access token");
    }

    return wrapZodFetch(
      GetDeploymentResponseBody,
      `${this.apiURL}/api/v1/deployments/${deploymentId}`,
      {
        headers: this.getHeaders(),
      }
    );
  }

  async getDeploymentBuildArgs(deploymentId: string) {
    if (!this.accessToken) {
      throw new Error("getDeploymentBuildArgs: No access token");
    }

    const fetchFrom = (path: string) =>
      wrapZodFetch(
        GetDeploymentBuildEnvVarsResponseBody,
        `${this.apiURL}/api/v1/deployments/${deploymentId}/${path}`,
        {
          headers: this.getHeaders(),
        }
      );

    const result = await fetchFrom("build-args");
    // Servers older than the build-args path only serve the original one
    if (!result.success && result.statusCode === 404) {
      return fetchFrom("build-env-vars");
    }
    return result;
  }

  async getCliPlatformNotification(projectRef?: string, signal?: AbortSignal) {
    if (!this.accessToken) {
      return { success: true as const, data: { notification: null } };
    }

    const url = new URL("/api/v1/platform-notifications", this.apiURL);
    if (projectRef) {
      url.searchParams.set("projectRef", projectRef);
    }

    return wrapZodFetch(CliPlatformNotificationResponseSchema, url.href, {
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        "Content-Type": "application/json",
        "x-trigger-cli-version": VERSION,
      },
      signal,
    });
  }

  async triggerTaskRun(taskId: string, body?: TriggerTaskRequestBody) {
    if (!this.accessToken) {
      throw new Error("triggerTaskRun: No access token");
    }

    return wrapZodFetch(
      TriggerTaskResponse,
      `${this.apiURL}/api/v1/tasks/${encodeTaskIdForPath(taskId)}/trigger`,
      {
        method: "POST",
        headers: this.getHeaders(),
        body: JSON.stringify(body ?? {}),
      }
    );
  }

  get dev() {
    return {
      config: this.devConfig.bind(this),
      presenceConnection: this.devPresenceConnection.bind(this),
      dequeue: this.devDequeue.bind(this),
      sendDebugLog: this.devSendDebugLog.bind(this),
      getRunExecutionData: this.devGetRunExecutionData.bind(this),
      heartbeatRun: this.devHeartbeatRun.bind(this),
      startRunAttempt: this.devStartRunAttempt.bind(this),
      completeRunAttempt: this.devCompleteRunAttempt.bind(this),
      disconnect: this.devDisconnect.bind(this),
      setEngineURL: this.setEngineURL.bind(this),
    } as const;
  }

  get workers() {
    return {
      list: this.listWorkers.bind(this),
      create: this.createWorker.bind(this),
    };
  }

  get deployments() {
    return {
      unmanaged: {
        latest: this.getLatestUnmanagedDeployment.bind(this),
      },
    };
  }

  private async getLatestUnmanagedDeployment() {
    if (!this.accessToken) {
      throw new Error("getLatestUnmanagedDeployment: No access token");
    }

    return wrapZodFetch(
      GetLatestDeploymentResponseBody,
      `${this.apiURL}/api/v1/deployments/latest`,
      {
        headers: this.getHeaders(),
      }
    );
  }

  private async listWorkers() {
    if (!this.accessToken) {
      throw new Error("listWorkers: No access token");
    }

    return wrapZodFetch(WorkersListResponseBody, `${this.apiURL}/api/v1/workers`, {
      headers: this.getHeaders(),
    });
  }

  private async createWorker(options: WorkersCreateRequestBody) {
    if (!this.accessToken) {
      throw new Error("createWorker: No access token");
    }

    return wrapZodFetch(WorkersCreateResponseBody, `${this.apiURL}/api/v1/workers`, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(options),
    });
  }

  private async devConfig(freshWorkerKey?: string): Promise<ApiResult<DevConfigResponseBody>> {
    const accessToken = freshWorkerKey ?? this.accessToken;
    if (!accessToken) {
      throw new Error("devConfig: No access token");
    }

    const fetchConfig = () =>
      wrapZodFetch(DevConfigResponseBody, `${this.engineURL}/engine/v1/dev/config`, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: "application/json",
          [DEV_RUN_TOKENS_HEADER]: "1",
          ...this.getBranchHeader(),
        },
      });

    let result = await fetchConfig();
    if (freshWorkerKey) {
      // A newly minted key may not be visible on the replica yet.
      for (const delay of DEV_WORKER_KEY_VISIBILITY_RETRY_DELAYS_MS) {
        if (result.success || result.statusCode !== 401 || result.shouldRetry === false) break;
        await sleep(delay);
        result = await fetchConfig();
      }
    }
    return result;
  }

  private devPresenceConnection(): EventSource {
    if (!this.accessToken) {
      throw new Error("connectToPresence: No access token");
    }

    const eventSource = new EventSource(`${this.engineURL}/engine/v1/dev/presence`, {
      fetch: (input, init) =>
        fetch(input, {
          ...init,
          headers: {
            ...init?.headers,
            Authorization: `Bearer ${this.accessToken}`,
            ...this.getBranchHeader(),
          },
        }),
    });

    eventSource.onopen = () => {
      logger.debug("Presence connection established");
    };

    eventSource.onerror = (error) => {
      logger.debug("Presence connection error", { error, readyState: eventSource.readyState });
    };

    return eventSource;
  }

  private async devDisconnect(
    body: DevDisconnectRequestBody
  ): Promise<ApiResult<DevDisconnectResponseBody>> {
    if (!this.accessToken) {
      throw new Error("devDisconnect: No access token");
    }

    return wrapZodFetch(DevDisconnectResponseBody, `${this.engineURL}/engine/v1/dev/disconnect`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        Accept: "application/json",
        ...this.getBranchHeader(),
      },
      body: JSON.stringify(body),
    });
  }

  private async devDequeue(
    body: DevDequeueRequestBody
  ): Promise<ApiResult<DevDequeueResponseBody>> {
    if (!this.accessToken) {
      throw new Error("devConfig: No access token");
    }

    return wrapZodFetch(DevDequeueResponseBody, `${this.engineURL}/engine/v1/dev/dequeue`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        Accept: "application/json",
        ...this.getBranchHeader(),
      },
      body: JSON.stringify(body),
    });
  }

  private async devSendDebugLog(
    runId: string,
    body: WorkloadDebugLogRequestBody
  ): Promise<ApiResult<unknown>> {
    if (!this.accessToken) {
      throw new Error("devConfig: No access token");
    }

    return wrapZodFetch(z.unknown(), `${this.engineURL}/engine/v1/dev/runs/${runId}/logs/debug`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        Accept: "application/json",
        "Content-Type": "application/json",
        ...this.getBranchHeader(),
      },
      body: JSON.stringify(body),
    });
  }

  private async devGetRunExecutionData(
    runId: string
  ): Promise<ApiResult<WorkloadRunLatestSnapshotResponseBody>> {
    return wrapZodFetch(
      WorkloadRunLatestSnapshotResponseBody,
      `${this.engineURL}/engine/v1/dev/runs/${runId}/snapshots/latest`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${this.accessToken}`,
          Accept: "application/json",
          ...this.getBranchHeader(),
        },
      }
    );
  }

  private async devHeartbeatRun(
    runId: string,
    snapshotId: string,
    body: WorkloadHeartbeatRequestBody
  ): Promise<ApiResult<WorkloadHeartbeatResponseBody>> {
    return wrapZodFetch(
      WorkloadHeartbeatResponseBody,
      `${this.engineURL}/engine/v1/dev/runs/${runId}/snapshots/${snapshotId}/heartbeat`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.accessToken}`,
          Accept: "application/json",
          "Content-Type": "application/json",
          ...this.getBranchHeader(),
        },
        body: JSON.stringify(body),
        // Bounds the controller's one-in-flight guard, as the managed heartbeat's deadline does.
        signal: AbortSignal.timeout(10_000),
      }
    );
  }

  private async devStartRunAttempt(
    runId: string,
    snapshotId: string,
    body?: WorkloadRunAttemptStartRequestBody
  ): Promise<ApiResult<WorkloadRunAttemptStartResponseBody>> {
    return wrapZodFetch(
      WorkloadRunAttemptStartResponseBody,
      `${this.engineURL}/engine/v1/dev/runs/${runId}/snapshots/${snapshotId}/attempts/start`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.accessToken}`,
          Accept: "application/json",
          ...this.getBranchHeader(),
        },
        body: JSON.stringify(body ?? {}),
      }
    );
  }

  private async devCompleteRunAttempt(
    runId: string,
    snapshotId: string,
    body: WorkloadRunAttemptCompleteRequestBody
  ): Promise<ApiResult<WorkloadRunAttemptCompleteResponseBody>> {
    return wrapZodFetch(
      WorkloadRunAttemptCompleteResponseBody,
      `${this.engineURL}/engine/v1/dev/runs/${runId}/snapshots/${snapshotId}/attempts/complete`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.accessToken}`,
          Accept: "application/json",
          ...this.getBranchHeader(),
        },
        body: JSON.stringify(body),
      }
    );
  }

  async listAlertCapabilities(projectRef: string, area?: string) {
    if (!this.accessToken) {
      throw new Error("listAlertCapabilities: No access token");
    }

    const url = new URL(
      `/api/v1/projects/${projectRef}/monitoring-alert-capabilities`,
      this.apiURL
    );
    if (area) {
      url.searchParams.set("area", area);
    }

    return wrapZodFetch(ListAlertCapabilitiesResponseBody, url.href, {
      headers: this.getHeaders(),
    });
  }

  async listAlerts(
    projectRef: string,
    params: {
      environment: "dev" | "staging" | "prod" | "preview";
      branch?: string;
      lifecycle?: string;
      attention?: string;
    }
  ) {
    if (!this.accessToken) {
      throw new Error("listAlerts: No access token");
    }

    const url = new URL(`/api/v1/projects/${projectRef}/monitoring-alerts`, this.apiURL);
    url.searchParams.set("environment", params.environment);
    if (params.branch) url.searchParams.set("branch", params.branch);
    if (params.lifecycle) url.searchParams.set("lifecycle", params.lifecycle);
    if (params.attention) url.searchParams.set("attention", params.attention);

    return wrapZodFetch(ListAlertsResponseBody, url.href, {
      headers: this.getHeaders(),
    });
  }

  async createAlert(projectRef: string, body: CreateMonitoringAlertRequestBody) {
    if (!this.accessToken) {
      throw new Error("createAlert: No access token");
    }

    return wrapZodFetch(
      CreateAlertResponseBody,
      `${this.apiURL}/api/v1/projects/${projectRef}/monitoring-alerts`,
      {
        method: "POST",
        headers: this.getHeaders(),
        body: JSON.stringify(body),
      }
    );
  }

  async analyzeAlertQuery(projectRef: string, query: string) {
    if (!this.accessToken) {
      throw new Error("analyzeAlertQuery: No access token");
    }

    return wrapZodFetch(
      z.object({ analysis: z.record(z.string(), z.unknown()) }),
      `${this.apiURL}/api/v1/projects/${projectRef}/monitoring-alerts/analyze-query`,
      {
        method: "POST",
        headers: this.getHeaders(),
        body: JSON.stringify({ query }),
      }
    );
  }

  async getAlert(projectRef: string, alertId: string) {
    if (!this.accessToken) {
      throw new Error("getAlert: No access token");
    }

    return wrapZodFetch(
      GetAlertResponseBody,
      `${this.apiURL}/api/v1/projects/${projectRef}/monitoring-alerts/${alertId}`,
      {
        headers: this.getHeaders(),
      }
    );
  }

  async resolveAlert(projectRef: string, alertId: string) {
    if (!this.accessToken) {
      throw new Error("resolveAlert: No access token");
    }

    return wrapZodFetch(
      AlertActionResponseBody,
      `${this.apiURL}/api/v1/projects/${projectRef}/monitoring-alerts/${alertId}`,
      {
        method: "POST",
        headers: this.getHeaders(),
        body: JSON.stringify({ action: "resolve" }),
      }
    );
  }

  private setEngineURL(engineURL: string) {
    this.engineURL = engineURL.replace(/\/$/, "");
  }

  private getHeaders() {
    return {
      ...this.options?.additionalHeaders,
      Authorization: `Bearer ${this.accessToken}`,
      "Content-Type": "application/json",
      "x-trigger-source": this.source,
      "x-trigger-cli-version": VERSION,
      ...this.getBranchHeader(),
    };
  }

  getBranchHeader(): Record<string, string> {
    return this.branch ? { "x-trigger-branch": this.branch } : {};
  }
}
