import type {
  BackgroundWorker,
  PrismaClientOrTransaction,
  RunEngineVersion,
  WorkerDeploymentType,
} from "@trigger.dev/database";
import { CURRENT_DEPLOYMENT_LABEL } from "@trigger.dev/core/v3/isomorphic";
import type { Prisma } from "~/db.server";
import { prisma } from "~/db.server";
import type { AuthenticatedEnvironment } from "~/services/apiAuth.server";

type WorkerDeploymentWithWorkerTasks = Prisma.WorkerDeploymentGetPayload<{
  select: {
    id: true;
    imageReference: true;
    version: true;
    templateKey: true;
    worker: {
      select: {
        id: true;
        friendlyId: true;
        version: true;
        sdkVersion: true;
        cliVersion: true;
        supportsLazyAttempts: true;
        engine: true;
        tasks: {
          select: {
            id: true;
            friendlyId: true;
            slug: true;
            filePath: true;
            exportName: true;
            triggerSource: true;
            machineConfig: true;
            maxDurationInSeconds: true;
            queueConfig: true;
            queueId: true;
            payloadSchema: true;
            fileId: true;
          };
        };
      };
    };
  };
}>;

/**
 * Finds the current worker deployment for a given environment.
 *
 * @param environmentId - The ID of the environment to find the current worker deployment for.
 * @param label - The label of the current worker deployment to find.
 * @param type - The type of worker deployment to find. If the current deployment is NOT of this type,
 *   we will return the latest deployment of the given type.
 */
export async function findCurrentWorkerDeployment({
  environmentId,
  label = CURRENT_DEPLOYMENT_LABEL,
  type,
  prismaClient,
}: {
  environmentId: string;
  label?: string;
  type?: WorkerDeploymentType;
  prismaClient?: PrismaClientOrTransaction;
}): Promise<WorkerDeploymentWithWorkerTasks | undefined> {
  const $prisma = prismaClient ?? prisma;

  const promotion = await $prisma.workerDeploymentPromotion.findFirst({
    where: {
      environmentId,
      label,
    },
    select: {
      deployment: {
        select: {
          id: true,
          imageReference: true,
          version: true,
          templateKey: true,
          type: true,
          worker: {
            select: {
              id: true,
              friendlyId: true,
              version: true,
              sdkVersion: true,
              cliVersion: true,
              supportsLazyAttempts: true,
              tasks: true,
              engine: true,
            },
          },
        },
      },
    },
  });

  if (!promotion) {
    return undefined;
  }

  if (!type) {
    return promotion.deployment;
  }

  if (promotion.deployment.type === type) {
    return promotion.deployment;
  }

  // We need to get the latest deployment of the given type
  const latestDeployment = await $prisma.workerDeployment.findFirst({
    where: {
      environmentId,
      type,
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: {
      id: true,
      imageReference: true,
      version: true,
      templateKey: true,
      type: true,
      worker: {
        select: {
          id: true,
          friendlyId: true,
          version: true,
          sdkVersion: true,
          cliVersion: true,
          supportsLazyAttempts: true,
          tasks: true,
          engine: true,
        },
      },
    },
  });

  if (!latestDeployment) {
    return undefined;
  }

  return latestDeployment;
}

export async function getCurrentWorkerDeploymentEngineVersion(
  environmentId: string,
  label = CURRENT_DEPLOYMENT_LABEL
): Promise<RunEngineVersion | undefined> {
  const promotion = await prisma.workerDeploymentPromotion.findFirst({
    where: {
      environmentId,
      label,
    },
    select: {
      deployment: {
        select: {
          type: true,
        },
      },
    },
  });

  if (typeof promotion?.deployment.type === "string") {
    return promotion.deployment.type === "V1" ? "V1" : "V2";
  }

  return undefined;
}

export async function findCurrentWorkerVersion(
  environment: Pick<AuthenticatedEnvironment, "id" | "type">,
  prismaClient: PrismaClientOrTransaction = prisma
): Promise<{ id: string; version: string } | null> {
  if (environment.type === "DEVELOPMENT") {
    return prismaClient.backgroundWorker.findFirst({
      where: { runtimeEnvironmentId: environment.id },
      select: { id: true, version: true },
      orderBy: { createdAt: "desc" },
    });
  }
  const promotion = await prismaClient.workerDeploymentPromotion.findFirst({
    where: { environmentId: environment.id, label: CURRENT_DEPLOYMENT_LABEL },
    select: { deployment: { select: { worker: { select: { id: true, version: true } } } } },
  });
  return promotion?.deployment.worker ?? null;
}

export async function findCurrentWorkerFromEnvironment(
  environment: Pick<AuthenticatedEnvironment, "id" | "type">,
  prismaClient: PrismaClientOrTransaction = prisma,
  label = CURRENT_DEPLOYMENT_LABEL
): Promise<Pick<
  BackgroundWorker,
  "id" | "friendlyId" | "version" | "sdkVersion" | "cliVersion" | "supportsLazyAttempts" | "engine"
> | null> {
  if (environment.type === "DEVELOPMENT") {
    const latestDevWorker = await prismaClient.backgroundWorker.findFirst({
      where: {
        runtimeEnvironmentId: environment.id,
      },
      select: {
        id: true,
        friendlyId: true,
        version: true,
        sdkVersion: true,
        cliVersion: true,
        supportsLazyAttempts: true,
        engine: true,
      },
      orderBy: {
        createdAt: "desc",
      },
    });
    return latestDevWorker;
  } else {
    const deployment = await findCurrentWorkerDeployment({
      environmentId: environment.id,
      label,
      prismaClient,
    });
    return deployment?.worker ?? null;
  }
}

/**
 * The deployment promoted as current in an environment (its version and worker), or undefined if
 * nothing is promoted. One small read: not the worker's tasks.
 */
export async function findCurrentDeployment(
  environmentId: string,
  prismaClient?: PrismaClientOrTransaction
): Promise<
  { version: string; workerId: string | null; createdAt: Date; deployedAt: Date | null } | undefined
> {
  const promotion = await (prismaClient ?? prisma).workerDeploymentPromotion.findFirst({
    where: { environmentId, label: CURRENT_DEPLOYMENT_LABEL },
    select: {
      deployment: { select: { version: true, workerId: true, createdAt: true, deployedAt: true } },
    },
  });
  return promotion?.deployment;
}

/** The version promoted as current in an environment, or undefined if nothing is promoted. */
export async function findCurrentDeploymentVersion(
  environmentId: string,
  prismaClient?: PrismaClientOrTransaction
): Promise<string | undefined> {
  // Two reads (promotion, deployment).
  const promotion = await (prismaClient ?? prisma).workerDeploymentPromotion.findFirst({
    where: { environmentId, label: CURRENT_DEPLOYMENT_LABEL },
    select: { deployment: { select: { version: true } } },
  });
  return promotion?.deployment.version;
}

/**
 * The version new runs start on: the newest version in Development, the promoted one elsewhere.
 * Undefined when there's none yet. Load it once per page and pass it down, not once per row.
 */
export async function findCurrentVersion(
  environment: Pick<AuthenticatedEnvironment, "id" | "type">,
  prismaClient?: PrismaClientOrTransaction
): Promise<string | undefined> {
  if (environment.type !== "DEVELOPMENT") {
    return findCurrentDeploymentVersion(environment.id, prismaClient);
  }
  const worker = await (prismaClient ?? prisma).backgroundWorker.findFirst({
    where: { runtimeEnvironmentId: environment.id },
    orderBy: { createdAt: "desc" },
    select: { version: true },
  });
  return worker?.version;
}
