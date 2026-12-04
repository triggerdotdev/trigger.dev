import { isReadReplicaClient } from "@internal/run-store";
import type { RuntimeEnvironmentType } from "@trigger.dev/database";
import { $replica } from "~/db.server";
import { authenticatedEnvironmentForAuthentication } from "~/services/apiAuth.server";
import { authorizePatEnvironmentAccess } from "~/services/environmentVariableApiAccess.server";
import { rbac } from "~/services/rbac.server";
import { runStore } from "~/v3/runStore.server";
import { memberProjects } from "./projectsList.server";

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

// Answers only where the env JWT route would mint for this user; a thrown Response means no.
export async function locateRunForUser(
  runId: string,
  userId: string,
  request: Request,
  reads: RunReads = productionReads()
) {
  const projects = await memberProjects(userId);
  const projectId = await findRunProjectId(
    runId,
    projects.map(({ id }) => id),
    reads
  );
  const project = projects.find(({ id }) => id === projectId);
  if (!project) return null;

  const found = await findRunEnvironment(runId, project.id, reads);
  if (!found) return null;

  const environment = await authenticatedEnvironmentForAuthentication(
    { type: "personalAccessToken", result: { userId } },
    project.externalRef,
    found.environment,
    found.branch,
    { organizationScoped: true }
  );
  if (environment.id !== found.environmentId) return null;

  const scope = { organizationId: environment.organizationId, projectId: environment.project.id };
  const denied = await authorizePatEnvironmentAccess({
    request,
    authType: "personalAccessToken",
    ...scope,
    envType: environment.type,
    resource: "apiKeys",
    action: "read",
  });
  if (denied) return null;
  const scoped = await rbac.authenticatePat(request, scope);
  if (!scoped.ok || !scoped.ability.can("read", { type: "runs", envType: environment.type })) {
    return null;
  }

  return {
    projectRef: project.externalRef,
    environment: found.environment,
    ...(found.branch === undefined ? {} : { branch: found.branch }),
  };
}
