import { isReadReplicaClient } from "@internal/run-store";
import type { RuntimeEnvironmentType } from "@trigger.dev/database";
import { $replica } from "~/db.server";
import { runStore } from "~/v3/runStore.server";

const replicaReadClient = <T>(client: T): T | undefined =>
  isReadReplicaClient(client) ? client : undefined;

export type RunReads = { store: Pick<typeof runStore, "findRun">; replica: typeof $replica };

const productionReads = (): RunReads => ({ store: runStore, replica: $replica });

const ENVIRONMENT_ARGUMENT: Record<RuntimeEnvironmentType, string> = {
  DEVELOPMENT: "dev",
  STAGING: "staging",
  PRODUCTION: "prod",
  PREVIEW: "preview",
};

export async function findRunProjectId(
  runId: string,
  projectIds: string[],
  { store, replica }: RunReads = productionReads()
) {
  if (projectIds.length === 0) return null;
  const run = await store.findRun(
    { friendlyId: runId, projectId: { in: projectIds } },
    { select: { projectId: true } },
    replicaReadClient(replica)
  );
  return run?.projectId ?? null;
}

// Replica only: a run not yet replicated is not found here and the call takes its usual path.
export async function findRunEnvironment(
  runId: string,
  projectId: string,
  { store, replica }: RunReads = productionReads()
) {
  const run = await store.findRun(
    { friendlyId: runId, projectId },
    { select: { runtimeEnvironmentId: true } },
    replicaReadClient(replica)
  );
  if (!run) return null;

  const environment = await replica.runtimeEnvironment.findFirst({
    where: { id: run.runtimeEnvironmentId, projectId },
    select: { type: true, branchName: true, parentEnvironmentId: true },
  });
  if (!environment) return null;

  return {
    environmentId: run.runtimeEnvironmentId,
    environment: ENVIRONMENT_ARGUMENT[environment.type],
    branch: environment.parentEnvironmentId ? (environment.branchName ?? undefined) : undefined,
  };
}
