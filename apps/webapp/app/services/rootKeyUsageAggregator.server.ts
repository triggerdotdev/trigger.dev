import type { AuthenticatedEnvironment } from "@trigger.dev/core/v3/auth/environment";
import {
  isSdkCredentialTelemetryOperation,
  isSdkCredentialTelemetryReason,
  SDK_CREDENTIAL_OPERATION_HEADER,
  SDK_CREDENTIAL_REASON_HEADER,
} from "@trigger.dev/core/v3";
import {
  createMetricsAggregator,
  type MetricsAggregatorOptions,
  type MetricsTenant,
} from "./metricsAggregator.server";

export type UsageEnvironment = Pick<
  AuthenticatedEnvironment,
  "id" | "organizationId" | "projectId"
> & {
  parentEnvironmentId?: string | null;
  parentEnvironment?: { id: string } | null;
};
export type RootKeyDependency =
  | "jwt_signed"
  | "jwt_verified"
  | "callback_signed"
  | "callback_verified";
type UsageOptions = Omit<MetricsAggregatorOptions<MetricsTenant>, "name" | "isEnabled">;

export function createRootKeyUsageAggregator(options: UsageOptions) {
  const metrics = createMetricsAggregator({
    ...options,
    name: "tenant root-key usage",
    isEnabled: () => true,
  });
  const recorded = new WeakSet<Request>();
  const now = options.now ?? Date.now;

  const recordSource = (
    environment: UsageEnvironment,
    source: RootKeyDependency | "unknown_origin" | "task_hint" | "authenticated_run"
  ) => {
    // Branches use their parent's root. Run tokens still belong to the branch itself.
    const environmentId =
      source === "authenticated_run"
        ? environment.id
        : (environment.parentEnvironment?.id ?? environment.parentEnvironmentId ?? environment.id);
    metrics.record(
      {
        organizationId: environment.organizationId,
        projectId: environment.projectId,
        environmentId,
      },
      [{ name: source, reducer: "max", value: now() }]
    );
  };

  // Only call after successful authentication. Headers never supply tenant identity.
  const record = (request: Request, credentialKind: string, environment: UsageEnvironment) => {
    if (credentialKind !== "root_api_key" && credentialKind !== "run_token") return;
    if (recorded.has(request)) return;
    recorded.add(request);

    const hasSelection =
      isSdkCredentialTelemetryOperation(request.headers.get(SDK_CREDENTIAL_OPERATION_HEADER)) &&
      isSdkCredentialTelemetryReason(request.headers.get(SDK_CREDENTIAL_REASON_HEADER));
    const hasTaskHint =
      request.headers.get("x-trigger-worker") === "true" ||
      request.headers.has("x-trigger-run-id") ||
      hasSelection;
    const source =
      credentialKind === "run_token"
        ? "authenticated_run"
        : hasTaskHint
          ? "task_hint"
          : "unknown_origin";

    recordSource(environment, source);
  };

  return { record, recordSource, flush: metrics.flush, start: metrics.start, stop: metrics.stop };
}
