import type { CliApiClient } from "../apiClient.js";

export async function readBuildEnvVars(apiClient: CliApiClient, projectRef: string) {
  const result = await apiClient.getBuildEnvironmentVariables(projectRef);

  if (!result.success) {
    throw new Error(`Failed to read the environment variables for this build: ${result.error}`);
  }

  return result.data;
}

export async function syncEnvVarsWithServer(
  apiClient: CliApiClient,
  projectRef: string,
  environmentSlug: string,
  envVars: Record<string, string>,
  parentEnvVars?: Record<string, string>,
  secretEnvVars?: Record<string, string>,
  secretParentEnvVars?: Record<string, string>,
  deploymentId?: string
) {
  const hasNonSecret =
    Object.keys(envVars).length > 0 || Object.keys(parentEnvVars ?? {}).length > 0;
  const hasSecret =
    Object.keys(secretEnvVars ?? {}).length > 0 ||
    Object.keys(secretParentEnvVars ?? {}).length > 0;

  let skippedCount = 0;
  const parentResults: boolean[] = [];

  // The import API applies isSecret per call, so secret and non-secret vars go in separate calls.
  if (hasNonSecret) {
    const result = await apiClient.importEnvVars(projectRef, environmentSlug, {
      variables: envVars,
      parentVariables: nonEmpty(parentEnvVars),
      override: true,
      fromBuild: { deploymentId },
    });
    if (!result.success) return result;
    skippedCount += result.data.skippedCount ?? 0;
    if (result.data.parentSucceeded !== undefined) parentResults.push(result.data.parentSucceeded);
  }

  if (hasSecret) {
    const result = await apiClient.importEnvVars(projectRef, environmentSlug, {
      variables: secretEnvVars ?? {},
      parentVariables: nonEmpty(secretParentEnvVars),
      override: true,
      isSecret: true,
      fromBuild: { deploymentId },
    });
    if (!result.success) return result;
    skippedCount += result.data.skippedCount ?? 0;
    if (result.data.parentSucceeded !== undefined) parentResults.push(result.data.parentSucceeded);
  }

  const parentSynced = parentResults.length > 0 && parentResults.every(Boolean);

  return { success: true as const, data: { success: true, skippedCount, parentSynced } };
}

// The server reports parentSucceeded for any parentVariables it receives, even an empty map
function nonEmpty(variables?: Record<string, string>) {
  return variables && Object.keys(variables).length > 0 ? variables : undefined;
}

export function skippedSyncWarning(skippedCount: number, rawDeploymentLink?: string) {
  if (skippedCount === 0) return undefined;

  return {
    header:
      skippedCount === 1
        ? "1 variable was not synced because it is not available in builds"
        : `${skippedCount} variables were not synced because they are not available in builds`,
    body:
      rawDeploymentLink && process.env.TRIGGER_DEPLOYMENT_LINK_OUTPUT_DISABLED !== "1"
        ? `See the deployment: ${rawDeploymentLink}`
        : undefined,
  };
}
