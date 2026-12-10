import type { WorkerInstanceGroup, WorkloadType } from "@trigger.dev/database";
import { Prisma, WorkerInstanceGroupType } from "@trigger.dev/database";
import { WithRunEngine } from "../baseService.server";
import { isWorkerGroupAllowedForProject } from "./workerGroupAccess";
import { WorkerGroupTokenService } from "./workerGroupTokenService.server";
import { logger } from "~/services/logger.server";
import { $transaction } from "~/db.server";
import { FEATURE_FLAG, FeatureFlagCatalog } from "~/v3/featureFlags";
import { makeFlag, makeSetFlag } from "~/v3/featureFlags.server";
import { readEngineOrganizationFlags } from "~/v3/engineOrganizationFlags.server";
import { isComputeRegionAccessible, resolveComputeAccess } from "~/v3/regionAccess.server";

export class WorkerGroupService extends WithRunEngine {
  private readonly defaultNamePrefix = "worker_group";

  async createWorkerGroup({
    projectId,
    organizationId,
    name,
    description,
    type,
    hidden,
    workloadType,
    cloudProvider,
    location,
    region,
    staticIPs,
    enableFastPath,
  }: {
    projectId?: string;
    organizationId?: string;
    name?: string;
    description?: string;
    type?: WorkerInstanceGroupType;
    hidden?: boolean;
    workloadType?: WorkloadType;
    cloudProvider?: string;
    location?: string;
    region?: string;
    staticIPs?: string;
    enableFastPath?: boolean;
  }) {
    if (!name) {
      name = await this.generateWorkerName({ projectId });
    }

    const tokenService = new WorkerGroupTokenService({
      prisma: this._prisma,
      engine: this._engine,
    });
    const token = await tokenService.createToken();

    const resolvedType =
      type ?? (projectId ? WorkerInstanceGroupType.UNMANAGED : WorkerInstanceGroupType.MANAGED);

    const workerGroup = await this._prisma.workerInstanceGroup.create({
      data: {
        projectId,
        organizationId,
        type: resolvedType,
        masterQueue: this.generateMasterQueueName({ projectId, name }),
        tokenId: token.id,
        description,
        name,
        hidden,
        workloadType,
        cloudProvider,
        location,
        region,
        staticIPs,
        enableFastPath,
      },
    });

    if (workerGroup.type === WorkerInstanceGroupType.MANAGED) {
      const _managedCount = await this._prisma.workerInstanceGroup.count({
        where: {
          type: WorkerInstanceGroupType.MANAGED,
        },
      });

      const getFlag = makeFlag(this._prisma);
      const defaultWorkerInstanceGroupId = await getFlag({
        key: FEATURE_FLAG.defaultWorkerInstanceGroupId,
      });

      // If there's no global default yet we should set it to the new worker group
      if (!defaultWorkerInstanceGroupId) {
        const setFlag = makeSetFlag(this._prisma);
        await setFlag({
          key: FEATURE_FLAG.defaultWorkerInstanceGroupId,
          value: workerGroup.id,
        });
      }
    }

    return {
      workerGroup,
      token,
    };
  }

  /**
    This updates a single worker group.
    The name should never be updated. This would mean changing the masterQueue name which can have unexpected consequences.
    */
  async updateWorkerGroup({
    projectId,
    workerGroupId,
    description,
  }: {
    projectId: string;
    workerGroupId: string;
    description?: string;
  }) {
    const workerGroup = await this._prisma.workerInstanceGroup.findUnique({
      where: {
        id: workerGroupId,
        projectId,
      },
    });

    if (!workerGroup) {
      logger.error("[WorkerGroupService] No worker group found for update", {
        workerGroupId,
        description,
      });
      return;
    }

    await this._prisma.workerInstanceGroup.update({
      where: {
        id: workerGroup.id,
      },
      data: {
        description,
      },
    });
  }

  /**
    Turns the enqueue fast path on or off for a worker group. Nothing else on the group changes.
    Returns undefined if the group doesn't exist.
    */
  async setWorkerGroupFastPath({
    workerGroupId,
    enableFastPath,
  }: {
    workerGroupId: string;
    enableFastPath: boolean;
  }) {
    const workerGroup = await this._prisma.workerInstanceGroup.findUnique({
      where: { id: workerGroupId },
      select: { enableFastPath: true },
    });

    if (!workerGroup) {
      return;
    }

    let updatedWorkerGroup: WorkerInstanceGroup;
    try {
      updatedWorkerGroup = await this._prisma.workerInstanceGroup.update({
        where: { id: workerGroupId },
        data: { enableFastPath },
      });
    } catch (error) {
      // Deleted between the read and the update
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
        return;
      }
      throw error;
    }

    return {
      workerGroup: updatedWorkerGroup,
      previousEnableFastPath: workerGroup.enableFastPath,
    };
  }

  /**
    Sets or clears this worker group's enqueue fast path rollout percentage. The entry overrides the
    group's enableFastPath for its runs. Only this group's key in the global map changes; writes
    are serialised so concurrent changes to different groups don't overwrite each other. A null
    percentage removes the entry. Returns undefined if the group doesn't exist.
    */
  async setWorkerGroupFastPathRollout({
    workerGroupId,
    percentage,
  }: {
    workerGroupId: string;
    percentage: number | null;
  }) {
    const workerGroup = await this._prisma.workerInstanceGroup.findFirst({
      where: { id: workerGroupId },
      select: { id: true, name: true, masterQueue: true },
    });

    if (!workerGroup) {
      return;
    }

    const key = FEATURE_FLAG.enqueueFastPathRollout;
    const result = await $transaction(this._prisma, "setWorkerGroupFastPathRollout", async (tx) => {
      // The row may not exist yet, so lock on the key rather than on the row.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
      const row = await tx.featureFlag.findFirst({ where: { key } });
      const parsed = FeatureFlagCatalog[key].safeParse(row?.value ?? {});
      if (!parsed.success) {
        logger.warn("Replacing an invalid enqueue fast path rollout map", { value: row?.value });
      }
      const rollout: Record<string, number> = parsed.success ? { ...parsed.data } : {};
      const previous = rollout[workerGroup.masterQueue] ?? null;
      if (percentage === null) {
        delete rollout[workerGroup.masterQueue];
      } else {
        rollout[workerGroup.masterQueue] = percentage;
      }
      await tx.featureFlag.upsert({
        where: { key },
        create: { key, value: rollout },
        update: { value: rollout },
      });
      return { previous, current: percentage };
    });

    if (!result) {
      return;
    }

    return { workerGroup, previousPercentage: result.previous, percentage: result.current };
  }

  /**
    This lists worker groups.
    Without a project ID, only shared worker groups will be returned.
    With a project ID, in addition to all shared worker groups, ones associated with the project will also be returned.
    */
  async listWorkerGroups({ projectId, listHidden }: { projectId?: string; listHidden?: boolean }) {
    const workerGroups = await this._prisma.workerInstanceGroup.findMany({
      where: {
        OR: [
          {
            type: WorkerInstanceGroupType.MANAGED,
          },
          {
            projectId,
          },
        ],
        AND: listHidden ? [] : [{ hidden: false }],
      },
    });

    return workerGroups;
  }

  async deleteWorkerGroup({
    projectId,
    workerGroupId,
  }: {
    projectId: string;
    workerGroupId: string;
  }) {
    const workerGroup = await this._prisma.workerInstanceGroup.findUnique({
      where: {
        id: workerGroupId,
      },
    });

    if (!workerGroup) {
      logger.error("[WorkerGroupService] WorkerGroup not found for deletion", {
        workerGroupId,
        projectId,
      });
      return;
    }

    if (workerGroup.projectId !== projectId) {
      logger.error("[WorkerGroupService] WorkerGroup does not belong to project", {
        workerGroupId,
        projectId,
      });
      return;
    }

    await this._prisma.workerInstanceGroup.delete({
      where: {
        id: workerGroupId,
      },
    });
  }

  async getGlobalDefaultWorkerGroup() {
    const flags = makeFlag(this._prisma);

    const defaultWorkerInstanceGroupId = await flags({
      key: FEATURE_FLAG.defaultWorkerInstanceGroupId,
    });

    if (!defaultWorkerInstanceGroupId) {
      logger.error("[WorkerGroupService] Default worker group not found in feature flags");
      return;
    }

    const workerGroup = await this._prisma.workerInstanceGroup.findUnique({
      where: {
        id: defaultWorkerInstanceGroupId,
      },
    });

    if (!workerGroup) {
      logger.error("[WorkerGroupService] Default worker group not found", {
        defaultWorkerInstanceGroupId,
      });
      return;
    }

    return workerGroup;
  }

  async getDefaultWorkerGroupForProject({
    projectId,
    regionOverride,
    organizationFeatureFlags,
  }: {
    projectId: string;
    regionOverride?: string;
    /** The org's flags when the caller already has them; otherwise read from the cached replica reader. */
    organizationFeatureFlags?: unknown;
  }): Promise<WorkerInstanceGroup | undefined> {
    const project = await this._prisma.project.findFirst({
      where: {
        id: projectId,
      },
      include: {
        defaultWorkerGroup: true,
      },
    });

    if (!project) {
      throw new Error("Project not found.");
    }

    // If they've specified a region, we need to check they have access to it
    if (regionOverride) {
      const workerGroup = await this._prisma.workerInstanceGroup.findFirst({
        where: {
          masterQueue: regionOverride,
        },
      });

      if (!workerGroup) {
        throw new Error(`The region you specified doesn't exist ("${regionOverride}").`);
      }

      // The masterQueue-only lookup above can resolve another project's
      // UNMANAGED group, so reject groups not usable by this project
      // (see isWorkerGroupAllowedForProject).
      if (!isWorkerGroupAllowedForProject(workerGroup, project.id)) {
        throw new Error(`The region you specified isn't available to you ("${regionOverride}").`);
      }

      // If they're restricted, check they have access
      if (project.allowedWorkerQueues.length > 0) {
        if (project.allowedWorkerQueues.includes(workerGroup.masterQueue)) {
          return workerGroup;
        }

        throw new Error(
          `You don't have access to this region ("${regionOverride}"). You can use the following regions: ${project.allowedWorkerQueues.join(
            ", "
          )}.`
        );
      }

      if (workerGroup.hidden) {
        throw new Error(`The region you specified isn't available to you ("${regionOverride}").`);
      }

      if (workerGroup.workloadType === "MICROVM") {
        const hasComputeAccess = await resolveComputeAccess(
          this._prisma,
          organizationFeatureFlags !== undefined
            ? organizationFeatureFlags
            : await readEngineOrganizationFlags(project.organizationId)
        );

        if (!isComputeRegionAccessible(workerGroup, hasComputeAccess)) {
          throw new Error(`The region you specified isn't available to you ("${regionOverride}").`);
        }
      }

      return workerGroup;
    }

    if (project.defaultWorkerGroup) {
      return project.defaultWorkerGroup;
    }

    return await this.getGlobalDefaultWorkerGroup();
  }

  async setDefaultWorkerGroupForProject({
    projectId,
    workerGroupId,
  }: {
    projectId: string;
    workerGroupId: string;
  }) {
    const workerGroup = await this._prisma.workerInstanceGroup.findUnique({
      where: {
        id: workerGroupId,
      },
    });

    if (!workerGroup) {
      logger.error("[WorkerGroupService] WorkerGroup not found", {
        workerGroupId,
      });
      return;
    }

    await this._prisma.project.update({
      where: {
        id: projectId,
      },
      data: {
        defaultWorkerGroupId: workerGroupId,
      },
    });
  }

  private async generateWorkerName({ projectId }: { projectId?: string }) {
    const workerGroups = await this._prisma.workerInstanceGroup.count({
      where: {
        projectId: projectId ?? null,
      },
    });

    return `${this.defaultNamePrefix}_${workerGroups + 1}`;
  }

  private generateMasterQueueName({ projectId, name }: { projectId?: string; name: string }) {
    if (!projectId) {
      return name;
    }

    return `${projectId}-${name}`;
  }
}
