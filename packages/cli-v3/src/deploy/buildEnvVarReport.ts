import { ReportBuildEnvironmentVariablesRequestBody } from "@trigger.dev/core/v3";
import { log } from "@clack/prompts";
import type { CliApiClient } from "../apiClient.js";
import type { BuildEnvVarReport } from "../build/envVarReport.js";
import { logger } from "../utilities/logger.js";

const MAX_NAMES = 1_000;
// The server refuses bodies over 256 KiB
const MAX_BODY_BYTES = 240 * 1024;
const nameSchema = ReportBuildEnvironmentVariablesRequestBody.shape.synced.unwrap().element;

export function toReportRequestBody(synced: {
  env: Set<string>;
  parent?: Set<string>;
}): ReportBuildEnvironmentVariablesRequestBody {
  let budget = MAX_BODY_BYTES;

  const names = (values: Iterable<string>) => {
    const kept: string[] = [];
    for (const name of [...new Set(values)].sort()) {
      if (kept.length === MAX_NAMES) break;
      if (!nameSchema.safeParse(name).success) continue;
      const bytes = Buffer.byteLength(JSON.stringify(name)) + 1;
      if (bytes > budget) break;
      budget -= bytes;
      kept.push(name);
    }
    return kept;
  };

  return {
    synced: names(synced.env),
    ...(synced.parent ? { syncedParent: names(synced.parent) } : {}),
  };
}

export async function postBuildEnvVarReport(
  apiClient: CliApiClient,
  deploymentId: string,
  body: ReportBuildEnvironmentVariablesRequestBody,
  timeoutMs?: number
) {
  const result = await apiClient
    .reportBuildEnvironmentVariables(deploymentId, body, timeoutMs)
    .catch((error: unknown) => ({ success: false as const, error, statusCode: undefined }));

  if (!result.success) {
    // An older server has no report route and answers 404 with an HTML page
    logger.debug("The server did not store the build's variable report", {
      statusCode: result.statusCode,
      ...(result.statusCode === 404 ? {} : { error: String(result.error).slice(0, 200) }),
    });
  }

  return result.success;
}

/** Lets the server record the names a sync skipped before the deployment existed. */
export async function reportBuildEnvVars(
  apiClient: CliApiClient,
  deploymentId: string,
  report: BuildEnvVarReport,
  options: { parentSynced: boolean }
) {
  const body = toReportRequestBody({
    env: report.synced,
    // The import succeeds when either side does, so the parent's names need its own answer
    parent: options.parentSynced ? report.syncedParent : undefined,
  });
  if (!body.synced?.length && !body.syncedParent?.length) return false;

  return postBuildEnvVarReport(apiClient, deploymentId, body);
}

export function countBuildVariables(buildVariables: Record<string, string>) {
  // TRIGGER_ names are the platform's own, not the project's
  return Object.keys(buildVariables).filter((name) => !name.startsWith("TRIGGER_")).length;
}

export function printBuildVariablesCount(count: number, plain: boolean | undefined) {
  const message =
    count === 1
      ? "1 environment variable is available to this build"
      : `${count} environment variables are available to this build`;

  if (plain) {
    console.log(message);
  } else {
    log.info(message);
  }
}
