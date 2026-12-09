import { z } from "zod/v4";
import type {
  WorkerApiConnectRequestBody,
  WorkerApiDequeueRequestBody,
  WorkerApiHeartbeatRequestBody,
  WorkerApiRunAttemptCompleteRequestBody,
  WorkerApiRunAttemptStartRequestBody,
  WorkerApiRunHeartbeatRequestBody,
  WorkerApiRunReleaseRequestBody,
  WorkerApiRunRestoreOutcomeRequestBody,
  WorkerApiDebugLogBody,
  WorkerApiSuspendRunRequestBody,
} from "./schemas.js";
import {
  WorkerApiConnectResponseBody,
  WorkerApiContinueRunExecutionResponseBody,
  WorkerApiDequeueResponseBody,
  WorkerApiHeartbeatResponseBody,
  WorkerApiRunAttemptCompleteResponseBody,
  WorkerApiRunAttemptStartResponseBody,
  WorkerApiRunHeartbeatResponseBody,
  WorkerApiRunLatestSnapshotResponseBody,
  WorkerApiRunReleaseResponseBody,
  WorkerApiRunRestoreOutcomeResponseBody,
  WorkerApiSuspendRunResponseBody,
  WorkerApiRunSnapshotsSinceResponseBody,
} from "./schemas.js";
import type { SupervisorClientCommonOptions, SupervisorHttpRequestMetric } from "./types.js";
import {
  retryContinueWithinBudget,
  type ContinueRetryBudget,
  type ContinueRetrySummary,
} from "./continueRetry.js";
import { getDefaultWorkerHeaders } from "./util.js";
import { wrapZodFetch, type ApiResult, type ZodFetchOptions } from "../../zodfetch.js";
import { createHeaders } from "../util.js";
import { WORKER_HEADERS } from "../consts.js";
import { SimpleStructuredLogger } from "../../utils/structuredLogger.js";
import type { AnyZodSchema, inferZodSchemaOutput } from "../../types/schemas.js";

type SupervisorHttpClientOptions = SupervisorClientCommonOptions;

export class SupervisorHttpClient {
  private readonly apiUrl: string;
  private readonly workerToken: string;
  private readonly instanceName: string;
  private readonly defaultHeaders: Record<string, string>;
  private readonly sendRunDebugLogs: boolean;
  private readonly resolveResponseSchema: SupervisorClientCommonOptions["resolveResponseSchema"];
  private readonly onHttpRequestComplete?: (metric: SupervisorHttpRequestMetric) => void;

  private readonly logger = new SimpleStructuredLogger("supervisor-http-client");

  constructor(opts: SupervisorHttpClientOptions) {
    this.apiUrl = opts.apiUrl.replace(/\/$/, "");
    this.workerToken = opts.workerToken;
    this.instanceName = opts.instanceName;
    this.defaultHeaders = getDefaultWorkerHeaders(opts);
    this.sendRunDebugLogs = opts.sendRunDebugLogs ?? false;
    this.resolveResponseSchema = opts.resolveResponseSchema;
    this.onHttpRequestComplete = opts.onHttpRequestComplete;

    if (!this.apiUrl) {
      throw new Error("apiURL is required and needs to be a non-empty string");
    }

    if (!this.workerToken) {
      throw new Error("workerToken is required and needs to be a non-empty string");
    }

    if (!this.instanceName) {
      throw new Error("instanceName is required and needs to be a non-empty string");
    }
  }

  private async request<T extends AnyZodSchema>(
    name: string,
    schema: T,
    url: string,
    requestInit?: RequestInit,
    options?: ZodFetchOptions<inferZodSchemaOutput<T>>
  ): Promise<ApiResult<inferZodSchemaOutput<T>>> {
    const start = performance.now();
    const result = await wrapZodFetch(
      this.resolveResponseSchema?.(schema) ?? schema,
      url,
      requestInit,
      options
    );

    if (this.onHttpRequestComplete) {
      const durationMs = performance.now() - start;
      const method = requestInit?.method ?? "GET";

      if (result.success) {
        this.onHttpRequestComplete({ name, method, status: "2xx", outcome: "ok", durationMs });
      } else if (result.statusCode === 200) {
        this.onHttpRequestComplete({
          name,
          method,
          status: "200",
          outcome: "invalid_response",
          durationMs,
        });
      } else if (typeof result.statusCode === "number") {
        this.onHttpRequestComplete({
          name,
          method,
          status: String(result.statusCode),
          outcome: "http_error",
          durationMs,
        });
      } else {
        this.onHttpRequestComplete({
          name,
          method,
          status: "none",
          outcome: "network_error",
          durationMs,
        });
      }
    }

    return result;
  }

  async connect(body: WorkerApiConnectRequestBody) {
    return this.request(
      "connect",
      WorkerApiConnectResponseBody,
      `${this.apiUrl}/engine/v1/worker-actions/connect`,
      {
        method: "POST",
        headers: {
          ...this.defaultHeaders,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      }
    );
  }

  async dequeue(body: WorkerApiDequeueRequestBody) {
    return this.request(
      "dequeue",
      WorkerApiDequeueResponseBody,
      `${this.apiUrl}/engine/v1/worker-actions/dequeue`,
      {
        method: "POST",
        headers: {
          ...this.defaultHeaders,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      }
    );
  }

  async heartbeatWorker(body: WorkerApiHeartbeatRequestBody) {
    return this.request(
      "heartbeat_worker",
      WorkerApiHeartbeatResponseBody,
      `${this.apiUrl}/engine/v1/worker-actions/heartbeat`,
      {
        method: "POST",
        headers: {
          ...this.defaultHeaders,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      }
    );
  }

  async heartbeatRun(
    runId: string,
    snapshotId: string,
    body: WorkerApiRunHeartbeatRequestBody,
    runnerId?: string,
    environmentId?: string,
    sandboxRunId?: string,
    workloadToken?: string
  ) {
    return this.request(
      "heartbeat_run",
      WorkerApiRunHeartbeatResponseBody,
      `${this.apiUrl}/engine/v1/worker-actions/runs/${encodeURIComponent(runId)}/snapshots/${encodeURIComponent(snapshotId)}/heartbeat`,
      {
        method: "POST",
        headers: {
          ...this.defaultHeaders,
          ...this.runnerIdHeader(runnerId),
          ...this.environmentIdHeader(environmentId),
          ...createHeaders({ [WORKER_HEADERS.SANDBOX_RUN_ID]: sandboxRunId }),
          ...this.workloadTokenHeader(workloadToken),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      }
    );
  }

  async startRunAttempt(
    runId: string,
    snapshotId: string,
    body: WorkerApiRunAttemptStartRequestBody,
    runnerId?: string,
    environmentId?: string,
    sandboxRunId?: string,
    workloadToken?: string
  ) {
    return this.request(
      "start_run_attempt",
      WorkerApiRunAttemptStartResponseBody,
      `${this.apiUrl}/engine/v1/worker-actions/runs/${encodeURIComponent(runId)}/snapshots/${encodeURIComponent(snapshotId)}/attempts/start`,
      {
        method: "POST",
        headers: {
          ...this.defaultHeaders,
          ...this.runnerIdHeader(runnerId),
          ...this.environmentIdHeader(environmentId),
          ...createHeaders({ [WORKER_HEADERS.SANDBOX_RUN_ID]: sandboxRunId }),
          ...this.workloadTokenHeader(workloadToken),
        },
        body: JSON.stringify(body),
      }
    );
  }

  async completeRunAttempt(
    runId: string,
    snapshotId: string,
    body: WorkerApiRunAttemptCompleteRequestBody,
    runnerId?: string,
    environmentId?: string,
    workloadToken?: string
  ) {
    return this.request(
      "complete_run_attempt",
      WorkerApiRunAttemptCompleteResponseBody,
      `${this.apiUrl}/engine/v1/worker-actions/runs/${encodeURIComponent(runId)}/snapshots/${encodeURIComponent(snapshotId)}/attempts/complete`,
      {
        method: "POST",
        headers: {
          ...this.defaultHeaders,
          ...this.runnerIdHeader(runnerId),
          ...this.environmentIdHeader(environmentId),
          ...this.workloadTokenHeader(workloadToken),
        },
        body: JSON.stringify(body),
      }
    );
  }

  /** With `timeoutMs`, a single attempt that gives up after that long instead of retrying. */
  async getLatestSnapshot(
    runId: string,
    runnerId?: string,
    environmentId?: string,
    timeoutMs?: number
  ) {
    return this.request(
      "get_latest_snapshot",
      WorkerApiRunLatestSnapshotResponseBody,
      `${this.apiUrl}/engine/v1/worker-actions/runs/${encodeURIComponent(runId)}/snapshots/latest`,
      {
        method: "GET",
        headers: {
          ...this.defaultHeaders,
          ...this.runnerIdHeader(runnerId),
          ...this.environmentIdHeader(environmentId),
        },
        ...(timeoutMs !== undefined && { signal: AbortSignal.timeout(timeoutMs) }),
      },
      timeoutMs !== undefined ? { retry: { maxAttempts: 1 } } : undefined
    );
  }

  async getSnapshotsSince(
    runId: string,
    snapshotId: string,
    runnerId?: string,
    environmentId?: string,
    workloadToken?: string
  ) {
    return this.request(
      "get_snapshots_since",
      WorkerApiRunSnapshotsSinceResponseBody,
      `${this.apiUrl}/engine/v1/worker-actions/runs/${encodeURIComponent(runId)}/snapshots/since/${encodeURIComponent(snapshotId)}`,
      {
        method: "GET",
        headers: {
          ...this.defaultHeaders,
          ...this.runnerIdHeader(runnerId),
          ...this.environmentIdHeader(environmentId),
          ...this.workloadTokenHeader(workloadToken),
        },
      }
    );
  }

  async sendDebugLog(runId: string, body: WorkerApiDebugLogBody, runnerId?: string): Promise<void> {
    if (!this.sendRunDebugLogs) {
      return;
    }

    try {
      const res = await this.request(
        "send_debug_log",
        z.unknown(),
        `${this.apiUrl}/engine/v1/worker-actions/runs/${encodeURIComponent(runId)}/logs/debug`,
        {
          method: "POST",
          headers: {
            ...this.defaultHeaders,
            ...this.runnerIdHeader(runnerId),
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        }
      );

      if (!res.success) {
        this.logger.error("Failed to send debug log", { error: res.error });
      }
    } catch (error) {
      this.logger.error("Failed to send debug log (caught error)", { error });
    }
  }

  async continueRunExecution(
    runId: string,
    snapshotId: string,
    runnerId?: string,
    environmentId?: string,
    options?: {
      retryBudget?: ContinueRetryBudget;
      supportsSecretProxy?: boolean;
      supportsNetworkPolicy?: boolean;
      sandboxRunId?: string;
      workloadToken?: string;
    }
  ): Promise<
    ApiResult<WorkerApiContinueRunExecutionResponseBody> & { retry?: ContinueRetrySummary }
  > {
    const params = new URLSearchParams();
    if (options?.supportsSecretProxy) params.set("supportsSecretProxy", "1");
    if (options?.supportsNetworkPolicy) params.set("supportsNetworkPolicy", "1");
    const query = params.size ? `?${params}` : "";
    const continueRun = (retry: ZodFetchOptions["retry"], signal?: AbortSignal) =>
      this.request(
        "continue_run_execution",
        WorkerApiContinueRunExecutionResponseBody,
        `${this.apiUrl}/engine/v1/worker-actions/runs/${encodeURIComponent(runId)}/snapshots/${encodeURIComponent(snapshotId)}/continue${query}`,
        {
          method: "GET",
          headers: {
            ...this.defaultHeaders,
            ...this.runnerIdHeader(runnerId),
            ...this.environmentIdHeader(environmentId),
            ...createHeaders({ [WORKER_HEADERS.SANDBOX_RUN_ID]: options?.sandboxRunId }),
            ...this.workloadTokenHeader(options?.workloadToken),
          },
          signal,
        },
        { retry }
      );

    if (options?.retryBudget) {
      // Each attempt is a single request; the budget decides whether and when to try again.
      return retryContinueWithinBudget(
        (signal) => continueRun({ maxAttempts: 1 }, signal),
        options.retryBudget
      );
    }

    // This is the hop that reaches the engine, so it's where a transient
    // database outage during resume surfaces (as a retryable 5xx). Resuming
    // is idempotent server-side (guarded by the snapshot id), so retry
    // generously to ride out the outage rather than aborting the run.
    // `randomize` jitters the delay so a fleet of runs resuming at once
    // doesn't stampede the DB the moment it recovers.
    return continueRun({
      minTimeoutInMs: 500,
      maxTimeoutInMs: 10_000,
      maxAttempts: 8,
      factor: 2,
      randomize: true,
    });
  }

  async reportRestoreOutcome(
    runId: string,
    snapshotId: string,
    body: WorkerApiRunRestoreOutcomeRequestBody,
    runnerId?: string,
    environmentId?: string
  ) {
    return this.request(
      "report_restore_outcome",
      WorkerApiRunRestoreOutcomeResponseBody,
      `${this.apiUrl}/engine/v1/worker-actions/runs/${encodeURIComponent(runId)}/snapshots/${encodeURIComponent(snapshotId)}/restore-outcome`,
      {
        method: "POST",
        headers: {
          ...this.defaultHeaders,
          ...this.runnerIdHeader(runnerId),
          ...this.environmentIdHeader(environmentId),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      }
    );
  }

  /**
   * Gives back a run this worker dequeued but never started. The platform requeues it with the
   * engine's dequeue backoff and charges its dequeue budget, as the pending execution timeout
   * would; once that budget is spent the run fails instead, and `requeued` is false.
   */
  async releaseRun(
    runId: string,
    snapshotId: string,
    body: WorkerApiRunReleaseRequestBody,
    runnerId?: string,
    environmentId?: string
  ): Promise<ApiResult<WorkerApiRunReleaseResponseBody>> {
    return this.request(
      "release_run",
      WorkerApiRunReleaseResponseBody,
      `${this.apiUrl}/engine/v1/worker-actions/runs/${encodeURIComponent(runId)}/snapshots/${encodeURIComponent(snapshotId)}/release`,
      {
        method: "POST",
        headers: {
          ...this.defaultHeaders,
          ...this.runnerIdHeader(runnerId),
          ...this.environmentIdHeader(environmentId),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      }
    );
  }

  async preflightSuspend(
    runId: string,
    snapshotId: string,
    runnerId?: string,
    environmentId?: string
  ) {
    return this.request(
      "preflight_suspend",
      WorkerApiSuspendRunResponseBody,
      `${this.apiUrl}/engine/v1/worker-actions/runs/${encodeURIComponent(runId)}/snapshots/${encodeURIComponent(snapshotId)}/suspend/preflight`,
      {
        method: "POST",
        headers: {
          ...this.defaultHeaders,
          ...this.runnerIdHeader(runnerId),
          ...this.environmentIdHeader(environmentId),
        },
      }
    );
  }

  async submitSuspendCompletion({
    runId,
    snapshotId,
    runnerId,
    environmentId,
    body,
  }: {
    runId: string;
    snapshotId: string;
    runnerId?: string;
    body: WorkerApiSuspendRunRequestBody;
    environmentId?: string;
  }) {
    return this.request(
      "submit_suspend_completion",
      WorkerApiSuspendRunResponseBody,
      `${this.apiUrl}/engine/v1/worker-actions/runs/${encodeURIComponent(runId)}/snapshots/${encodeURIComponent(snapshotId)}/suspend`,
      {
        method: "POST",
        headers: {
          ...this.defaultHeaders,
          ...this.runnerIdHeader(runnerId),
          ...this.environmentIdHeader(environmentId),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      }
    );
  }

  private runnerIdHeader(runnerId?: string): Record<string, string> {
    return createHeaders({
      [WORKER_HEADERS.RUNNER_ID]: runnerId,
    });
  }

  private environmentIdHeader(environmentId?: string): Record<string, string> {
    return createHeaders({
      [WORKER_HEADERS.ENVIRONMENT_ID]: environmentId,
    });
  }

  private workloadTokenHeader(workloadToken?: string): Record<string, string> {
    return createHeaders({
      [WORKER_HEADERS.WORKLOAD_TOKEN]: workloadToken,
    });
  }
}
