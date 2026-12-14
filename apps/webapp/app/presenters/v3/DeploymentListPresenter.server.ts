import {
  Prisma,
  type WorkerDeploymentStatus,
  type WorkerInstanceGroupType,
} from "@trigger.dev/database";
import type { DeploymentDisplayStatus } from "~/components/runs/v3/DeploymentStatus";
import { sqlDatabaseSchema, type PrismaClient, prisma } from "~/db.server";
import { type Organization } from "~/models/organization.server";
import { type Project } from "~/models/project.server";
import { findEnvironmentBySlug } from "~/models/runtimeEnvironment.server";
import { type User } from "~/models/user.server";
import { processGitMetadata } from "./BranchesPresenter.server";
import { BranchTrackingConfigSchema, getTrackedBranchForEnvironment } from "~/v3/github";
import {
  VercelProjectIntegrationDataSchema,
  buildVercelDeploymentUrl,
} from "~/v3/vercel/vercelProjectIntegrationSchema";
import { resolveRedeploySource } from "~/v3/redeploy";
import { deploymentStatusFilterSql } from "./deploymentStatusFilter";
import { deploymentDaySql, safeTimeZone } from "~/v3/deploymentActivity.server";
import { tryCatch } from "@trigger.dev/core/utils";
import { env } from "~/env.server";
import { logger } from "~/services/logger.server";
import { deployCliVersionPolicy } from "~/v3/cliVersionPolicyInstance.server";
import { environmentCliVersionWarning } from "./cliVersionWarning.server";

const pageSize = 20;

export type DeploymentListFilters = {
  statuses?: DeploymentDisplayStatus[];
  branches?: string[];
  search?: string;
  /** YYYY-MM-DD: only deployments made that day, in `timeZone`. */
  day?: string;
  timeZone?: string;
};

function escapeLike(value: string) {
  return value.replace(/[\\%_]/g, "\\$&");
}

type DeploymentList = Awaited<ReturnType<DeploymentListPresenter["call"]>>;
export type DeploymentListItem = DeploymentList["deployments"][0];

export class DeploymentListPresenter {
  #prismaClient: PrismaClient;

  constructor(prismaClient: PrismaClient = prisma) {
    this.#prismaClient = prismaClient;
  }

  public async call({
    userId,
    projectSlug,
    organizationSlug,
    environmentSlug,
    page = 1,
    filters = {},
  }: {
    userId: User["id"];
    projectSlug: Project["slug"];
    organizationSlug: Organization["slug"];
    environmentSlug: string;
    page?: number;
    filters?: DeploymentListFilters;
  }) {
    const project = await this.#prismaClient.project.findFirstOrThrow({
      select: {
        id: true,
        organization: { select: { id: true, featureFlags: true } },
        connectedGithubRepository: {
          select: {
            branchTracking: true,
            previewDeploymentsEnabled: true,
            repository: {
              select: {
                htmlUrl: true,
                fullName: true,
              },
            },
          },
        },
      },
      where: {
        slug: projectSlug,
        organization: {
          slug: organizationSlug,
          members: {
            some: {
              userId,
            },
          },
        },
      },
    });

    const environment = await findEnvironmentBySlug(project.id, environmentSlug, userId);
    if (!environment) {
      throw new Error(`Environment not found`);
    }

    const statuses = filters.statuses?.length ? filters.statuses : undefined;
    const branches = filters.branches?.length ? filters.branches : undefined;
    const search = filters.search?.trim() || undefined;
    const day = filters.day;
    const hasFilters = !!(statuses || branches || search || day);

    // Served by @@index([environmentId, status, id]) when filtering by status, otherwise by
    // @@unique([environmentId, version]). Branch and version search filter the env's rows.
    const filterSql = Prisma.sql`${statuses ? deploymentStatusFilterSql(statuses) : Prisma.empty} ${branches ? Prisma.sql`AND wd."git"->>'commitRef' = ANY(${branches})` : Prisma.empty} ${
      search ? Prisma.sql`AND wd."version" ILIKE ${`%${escapeLike(search)}%`}` : Prisma.empty
    } ${day ? Prisma.sql`AND ${deploymentDaySql(day, safeTimeZone(filters.timeZone))}` : Prisma.empty}`;

    const [countRows, anyDeployment, labeledDeployments] = await Promise.all([
      this.#prismaClient.$queryRaw<{ count: bigint }[]>`
        SELECT COUNT(*) AS count FROM ${sqlDatabaseSchema}."WorkerDeployment" AS wd
        WHERE wd."environmentId" = ${environment.id} ${filterSql}`,
      hasFilters
        ? this.#prismaClient.workerDeployment.findFirst({
            where: { environmentId: environment.id },
            select: { id: true },
          })
        : null,
      this.#prismaClient.workerDeploymentPromotion.findMany({
        where: {
          environmentId: environment.id,
        },
        select: {
          deploymentId: true,
          label: true,
          deployment: { select: { version: true, shortCode: true } },
        },
      }),
    ]);
    const totalCount = Number(countRows[0]?.count ?? 0);
    const hasAnyDeployments = hasFilters ? !!anyDeployment : totalCount > 0;
    const currentPromotion = labeledDeployments.find((d) => d.label === "current");

    // Check for Vercel integration before the main query so we can conditionally LEFT JOIN
    let hasVercelIntegration = false;
    let vercelTeamSlug: string | undefined;
    let vercelProjectName: string | undefined;

    const vercelProjectIntegration =
      await this.#prismaClient.organizationProjectIntegration.findFirst({
        where: {
          projectId: project.id,
          deletedAt: null,
          organizationIntegration: {
            service: "VERCEL",
            deletedAt: null,
          },
        },
        select: {
          integrationData: true,
        },
      });

    if (vercelProjectIntegration) {
      const parsed = VercelProjectIntegrationDataSchema.safeParse(
        vercelProjectIntegration.integrationData
      );

      if (parsed.success && parsed.data.vercelTeamSlug) {
        hasVercelIntegration = true;
        vercelTeamSlug = parsed.data.vercelTeamSlug;
        vercelProjectName = parsed.data.vercelProjectName;
      }
    }

    const vercelSelect = hasVercelIntegration
      ? Prisma.sql`, id_dep."integrationDeploymentId"`
      : Prisma.sql``;
    const vercelJoin = hasVercelIntegration
      ? Prisma.sql`LEFT JOIN LATERAL (
        SELECT id_inner."integrationDeploymentId"
        FROM ${sqlDatabaseSchema}."IntegrationDeployment" as id_inner
        WHERE id_inner."deploymentId" = wd."id" AND id_inner."integrationName" = 'vercel'
        ORDER BY id_inner."createdAt" DESC
        LIMIT 1
      ) id_dep ON true`
      : Prisma.sql``;

    const deployments = await this.#prismaClient.$queryRaw<
      {
        id: string;
        shortCode: string;
        version: string;
        runtime: string | null;
        runtimeVersion: string | null;
        status: WorkerDeploymentStatus;
        environmentId: string;
        builtAt: Date | null;
        deployedAt: Date | null;
        tasksCount: bigint | null;
        userId: string | null;
        userName: string | null;
        userDisplayName: string | null;
        userAvatarUrl: string | null;
        type: WorkerInstanceGroupType;
        externalId: string | null;
        triggeredVia: string | null;
        git: Prisma.JsonValue | null;
        buildServerMetadata: Prisma.JsonValue | null;
        hasBuildEnvVars: boolean;
        createdAt: Date;
        isSuperseded: boolean;
        integrationDeploymentId: string | null;
      }[]
    >`
    SELECT
  wd."id",
  wd."shortCode",
  wd."version",
  COALESCE(bw."runtime", wd."runtime") AS "runtime",
  COALESCE(bw."runtimeVersion", wd."runtimeVersion") AS "runtimeVersion",
  (SELECT COUNT(*) FROM ${sqlDatabaseSchema}."BackgroundWorkerTask" WHERE "BackgroundWorkerTask"."workerId" = wd."workerId") AS "tasksCount",
  wd."environmentId",
  wd."status",
  u."id" AS "userId",
  u."name" AS "userName",
  u."displayName" AS "userDisplayName",
  u."avatarUrl" AS "userAvatarUrl",
  wd."builtAt",
  wd."deployedAt",
  wd."type",
  wd."externalId",
  wd."triggeredVia",
  wd."git",
  wd."buildServerMetadata",
  wd."buildEnvVars" IS NOT NULL AS "hasBuildEnvVars",
  wd."createdAt",
  wd."supersededById" IS NOT NULL AS "isSuperseded"
  ${vercelSelect}
FROM
  ${sqlDatabaseSchema}."WorkerDeployment" as wd
LEFT JOIN
  ${sqlDatabaseSchema}."User" as u ON wd."triggeredById" = u."id"
LEFT JOIN
  ${sqlDatabaseSchema}."BackgroundWorker" as bw ON wd."workerId" = bw."id"
${vercelJoin}
WHERE
  wd."projectId" = ${project.id}
  AND wd."environmentId" = ${environment.id}
  ${filterSql}
ORDER BY
  string_to_array(wd."version", '.')::int[] DESC
LIMIT ${pageSize} OFFSET ${pageSize * (page - 1)};`;

    const [cliVersionWarningError, cliVersionWarning] = await tryCatch(
      environmentCliVersionWarning(this.#prismaClient, {
        environmentId: environment.id,
        policy: deployCliVersionPolicy(project.organization),
        since: new Date(
          Date.now() - env.DEPLOY_CLI_VERSION_WARNING_LOOKBACK_DAYS * 24 * 60 * 60 * 1000
        ),
      })
    );
    if (cliVersionWarningError) {
      logger.error("Failed to load the CLI version warning", {
        environmentId: environment.id,
        error: cliVersionWarningError,
      });
    }

    const { connectedGithubRepository } = project;

    const branchTrackingOrError =
      connectedGithubRepository &&
      BranchTrackingConfigSchema.safeParse(connectedGithubRepository.branchTracking);
    const environmentGitHubBranch =
      branchTrackingOrError && branchTrackingOrError.success
        ? getTrackedBranchForEnvironment(
            branchTrackingOrError.data,
            connectedGithubRepository.previewDeploymentsEnabled,
            {
              type: environment.type,
              branchName: environment.branchName ?? undefined,
            }
          )
        : undefined;

    return {
      projectId: project.id,
      organizationId: environment.organizationId,
      environmentId: environment.id,
      environmentType: environment.type,
      // For the rows' skew protection threshold badges.
      skewProtectionThresholds: environment.skewProtectionThresholds,
      currentPage: page,
      totalPages: Math.ceil(totalCount / pageSize),
      hasAnyDeployments,
      hasFilters,
      // The current deploy can be on another page or filtered out; rollback and promote need it.
      currentDeployment: currentPromotion?.deployment,
      hasVercelIntegration,
      cliVersionWarning: cliVersionWarning ?? undefined,
      connectedGithubRepository: project.connectedGithubRepository ?? undefined,
      environmentGitHubBranch,
      deployments: deployments.map((deployment, index) => {
        const label = labeledDeployments.find(
          (labeledDeployment) => labeledDeployment.deploymentId === deployment.id
        );
        const redeploySource = resolveRedeploySource(deployment);

        let vercelDeploymentUrl: string | null = null;
        if (
          hasVercelIntegration &&
          deployment.integrationDeploymentId &&
          vercelTeamSlug &&
          vercelProjectName
        ) {
          vercelDeploymentUrl = buildVercelDeploymentUrl(
            vercelTeamSlug,
            vercelProjectName,
            deployment.integrationDeploymentId
          );
        }

        return {
          id: deployment.id,
          shortCode: deployment.shortCode,
          version: deployment.version,
          runtime: deployment.runtime,
          runtimeVersion: deployment.runtimeVersion,
          status: deployment.status,
          builtAt: deployment.builtAt,
          deployedAt: deployment.deployedAt,
          tasksCount: deployment.tasksCount ? Number(deployment.tasksCount) : null,
          label: label?.label,
          isBuilt: !!deployment.builtAt,
          isCurrent: label?.label === "current",
          isDeployed: deployment.status === "DEPLOYED",
          isLatest: page === 1 && index === 0 && !hasFilters,
          type: deployment.type,
          environment: {
            id: environment.id,
            type: environment.type,
            slug: environment.slug,
          },
          deployedBy: deployment.userId
            ? {
                id: deployment.userId,
                name: deployment.userName,
                displayName: deployment.userDisplayName,
                avatarUrl: deployment.userAvatarUrl,
              }
            : undefined,
          externalId: deployment.externalId,
          triggeredVia: deployment.triggeredVia,
          git: processGitMetadata(deployment.git),
          createdAt: deployment.createdAt,
          isSuperseded: deployment.status === "CANCELED" && deployment.isSuperseded,
          redeploySource:
            redeploySource?.kind === "artifact" && redeploySource.fromBundle
              ? ("bundle" as const)
              : (redeploySource?.kind ?? null),
          vercelDeploymentUrl,
        };
      }),
    };
  }

  public async findPageForVersion({
    userId,
    projectSlug,
    organizationSlug,
    environmentSlug,
    version,
  }: {
    userId: User["id"];
    projectSlug: Project["slug"];
    organizationSlug: Organization["slug"];
    environmentSlug: string;
    version: string;
  }) {
    const project = await this.#prismaClient.project.findFirstOrThrow({
      select: {
        id: true,
      },
      where: {
        slug: projectSlug,
        organization: {
          slug: organizationSlug,
          members: {
            some: {
              userId,
            },
          },
        },
      },
    });

    const environment = await findEnvironmentBySlug(project.id, environmentSlug, userId);
    if (!environment) {
      throw new Error(`Environment not found`);
    }

    // Find how many deployments have been made since this version
    const deploymentsSinceVersion = await this.#prismaClient.$queryRaw<{ count: bigint }[]>`
      SELECT COUNT(*) as count
      FROM ${sqlDatabaseSchema}."WorkerDeployment"
      WHERE "projectId" = ${project.id}
        AND "environmentId" = ${environment.id}
        AND string_to_array(version, '.')::int[] > string_to_array(${version}, '.')::int[]
    `;

    const count = Number(deploymentsSinceVersion[0].count);
    return Math.floor(count / pageSize) + 1;
  }
}
