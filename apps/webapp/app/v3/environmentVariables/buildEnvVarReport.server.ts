import type { ReportBuildEnvironmentVariablesRequestBody } from "@trigger.dev/core/v3";
import type { PrismaClient } from "@trigger.dev/database";
import { effectiveEnvironmentVariables } from "~/services/secretProxy/variables.server";
import { syncSkippedNames } from "./syncSkipped";

export const BUILD_ENV_VAR_REPORT_MAX_BODY_BYTES = 256 * 1024;

/** A second report for the same deployment adds to the first. False when there is no such deployment. */
export async function recordBuildEnvVarReport(
  db: PrismaClient,
  input: {
    environment: { id: string; projectId: string; parentEnvironmentId: string | null };
    deploymentId: string;
    report: ReportBuildEnvironmentVariablesRequestBody;
  }
): Promise<boolean> {
  const { environment, report } = input;
  const deployment = await db.workerDeployment.findFirst({
    where: { friendlyId: input.deploymentId, environmentId: environment.id },
    select: { id: true },
  });
  if (!deployment) return false;

  const lookUp = async (environmentId: string, keys: string[]) =>
    keys.length === 0
      ? []
      : effectiveEnvironmentVariables(db, environment.projectId, environmentId, undefined, keys);
  const ownSynced = await lookUp(environment.id, unique(report.synced ?? []));
  const parentSynced = environment.parentEnvironmentId
    ? await lookUp(environment.parentEnvironmentId, unique(report.syncedParent ?? []))
    : [];
  const skipped = syncSkippedNames({
    skipped: ownSynced.filter((v) => !v.availability.builds).map((v) => v.key),
    parentSkipped: parentSynced.filter((v) => !v.availability.builds).map((v) => v.key),
    writtenForBuilds: ownSynced
      .filter((v) => v.environmentId === environment.id && v.availability.builds)
      .map((v) => v.key),
  });
  if (skipped.length === 0) return true;

  await db.$executeRaw`
    UPDATE "WorkerDeployment"
    SET "syncSkippedEnvVars" = ARRAY(
        SELECT DISTINCT unnest("syncSkippedEnvVars" || ${skipped}::text[]) ORDER BY 1
      )
    WHERE id = ${deployment.id}`;

  return true;
}

function unique<T>(items: Iterable<T>) {
  return [...new Set(items)];
}
