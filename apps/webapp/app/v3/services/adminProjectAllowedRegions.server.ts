import { boundedIn } from "@trigger.dev/database";
import { FEATURE_FLAG } from "~/v3/featureFlags";
import { type FlagOrganization, makeFlag, orgFlags } from "~/v3/featureFlags.server";
import { defaultVisibilityFilter, resolveComputeAccess } from "~/v3/regionAccess.server";
import { BaseService } from "./baseService.server";
import { ServiceValidationError } from "./common.server";
import { isWorkerGroupAllowedForProject } from "./worker/workerGroupAccess";

export const ALLOWED_REGIONS_CHANGED = "The project's allowed regions changed in the meantime.";

const MAX_REGIONS_PER_REQUEST = 50;

export const TOO_MANY_REGIONS = `At most ${MAX_REGIONS_PER_REQUEST} regions per request`;
export const RESET_NOT_CONFIRMED =
  "Reset removes the allow list and needs explicit confirmation (confirm: true)";

export class AllowedRegionsConflictError extends ServiceValidationError {
  constructor() {
    super(ALLOWED_REGIONS_CHANGED, 409);
    this.name = "AllowedRegionsConflictError";
  }
}

export type AllowedRegionsChange = {
  previous: string[];
  current: string[];
  seededFrom: string[] | null;
};

type ChangeInput = {
  projectId: string;
  expectedAllowedRegions?: string[];
};

type RegionsInput = ChangeInput & { regions: string[] };

export class AdminProjectAllowedRegionsService extends BaseService {
  public async add({
    projectId,
    regions,
    expectedAllowedRegions,
  }: RegionsInput): Promise<AllowedRegionsChange> {
    assertRegionsRequested(regions);
    const project = await this.readProject(projectId, expectedAllowedRegions);
    const previous = project.allowedWorkerQueues;

    const alreadyListed = regions.filter((region) => previous.includes(region));
    if (alreadyListed.length > 0) {
      throw new ServiceValidationError(
        `Already in the allowed regions: ${alreadyListed.join(", ")}`,
        400
      );
    }

    await this.assertRegionsUsableByProject(project.id, regions);

    const seededFrom = previous.length === 0 ? await this.visibleRegions(project) : null;
    const current = [...new Set([...(seededFrom ?? previous), ...regions])];

    await this.write(project.id, previous, current);

    return { previous, current, seededFrom };
  }

  public async remove({
    projectId,
    regions,
    expectedAllowedRegions,
  }: RegionsInput): Promise<AllowedRegionsChange> {
    assertRegionsRequested(regions);
    const project = await this.readProject(projectId, expectedAllowedRegions);
    const previous = project.allowedWorkerQueues;

    const notListed = regions.filter((region) => !previous.includes(region));
    if (notListed.length > 0) {
      throw new ServiceValidationError(`Not in the allowed regions: ${notListed.join(", ")}`, 400);
    }

    const defaultMasterQueue =
      project.defaultWorkerGroup?.masterQueue ?? (await this.globalDefaultMasterQueue());
    if (defaultMasterQueue && regions.includes(defaultMasterQueue)) {
      throw new ServiceValidationError(
        `Cannot remove the project's default region: ${defaultMasterQueue}`,
        400
      );
    }

    const current = previous.filter((region) => !regions.includes(region));
    if (current.length === 0) {
      throw new ServiceValidationError(
        "Removing these regions would empty the allowed regions. Use reset to remove the restriction.",
        400
      );
    }

    await this.write(project.id, previous, current);

    return { previous, current, seededFrom: null };
  }

  public async get({ projectId }: { projectId: string }) {
    const project = await this.readProject(projectId);

    return {
      allowedRegions: project.allowedWorkerQueues,
      defaultRegion:
        project.defaultWorkerGroup?.masterQueue ?? (await this.globalDefaultMasterQueue()) ?? null,
    };
  }

  public async reset({
    projectId,
    expectedAllowedRegions,
    confirm,
  }: ChangeInput & { confirm: boolean }): Promise<AllowedRegionsChange> {
    if (confirm !== true) {
      throw new ServiceValidationError(RESET_NOT_CONFIRMED, 400);
    }

    const project = await this.readProject(projectId, expectedAllowedRegions);
    const previous = project.allowedWorkerQueues;

    await this.write(project.id, previous, []);

    return { previous, current: [], seededFrom: null };
  }

  private async readProject(projectId: string, expectedAllowedRegions?: string[]) {
    const project = await this._prisma.project.findFirst({
      where: { id: projectId },
      select: {
        id: true,
        allowedWorkerQueues: true,
        organization: { select: { id: true, featureFlags: true } },
        defaultWorkerGroup: { select: { id: true, masterQueue: true } },
      },
    });

    if (!project) {
      throw new ServiceValidationError("Project not found", 404);
    }

    if (
      expectedAllowedRegions !== undefined &&
      !sameList(expectedAllowedRegions, project.allowedWorkerQueues)
    ) {
      throw new AllowedRegionsConflictError();
    }

    return project;
  }

  private async assertRegionsUsableByProject(projectId: string, regions: string[]) {
    const groups = await this._prisma.workerInstanceGroup.findMany({
      where: { masterQueue: { in: boundedIn(regions) } },
      select: { masterQueue: true, type: true, projectId: true },
    });

    const unknown = regions.filter(
      (region) => !groups.some((group) => group.masterQueue === region)
    );
    if (unknown.length > 0) {
      throw new ServiceValidationError(`Unknown regions: ${unknown.join(", ")}`, 400);
    }

    const unusable = regions.filter((region) =>
      groups
        .filter((group) => group.masterQueue === region)
        .some((group) => !isWorkerGroupAllowedForProject(group, projectId))
    );
    if (unusable.length > 0) {
      throw new ServiceValidationError(
        `Regions belonging to another project: ${unusable.join(", ")}`,
        400
      );
    }
  }

  private async visibleRegions(project: {
    id: string;
    organization: FlagOrganization;
    defaultWorkerGroup: { masterQueue: string } | null;
  }): Promise<string[]> {
    const hasComputeAccess = await resolveComputeAccess(
      this._prisma,
      orgFlags(project.organization)
    );

    const visible = await this._prisma.workerInstanceGroup.findMany({
      where: defaultVisibilityFilter(hasComputeAccess),
      select: { masterQueue: true, type: true, projectId: true },
      orderBy: { name: "asc" },
    });

    const masterQueues = visible
      .filter((group) => isWorkerGroupAllowedForProject(group, project.id))
      .map((group) => group.masterQueue);

    const defaultMasterQueue =
      project.defaultWorkerGroup?.masterQueue ?? (await this.globalDefaultMasterQueue());

    return [...new Set([...masterQueues, ...(defaultMasterQueue ? [defaultMasterQueue] : [])])];
  }

  public async globalDefaultMasterQueue(): Promise<string | undefined> {
    const defaultWorkerGroupId = await makeFlag(this._prisma)({
      key: FEATURE_FLAG.defaultWorkerInstanceGroupId,
    });
    if (!defaultWorkerGroupId) {
      return undefined;
    }

    const group = await this._prisma.workerInstanceGroup.findFirst({
      where: { id: defaultWorkerGroupId },
      select: { masterQueue: true },
    });
    return group?.masterQueue;
  }

  private async write(projectId: string, previous: string[], current: string[]) {
    const written = await this._prisma.project.updateMany({
      where: { id: projectId, allowedWorkerQueues: { equals: previous } },
      data: { allowedWorkerQueues: current },
    });

    if (written.count === 0) {
      throw new AllowedRegionsConflictError();
    }
  }
}

function assertRegionsRequested(regions: string[]) {
  if (regions.length === 0) {
    throw new ServiceValidationError("No regions given", 400);
  }

  if (regions.length > MAX_REGIONS_PER_REQUEST) {
    throw new ServiceValidationError(TOO_MANY_REGIONS, 400);
  }

  const duplicated = regions.filter((region, index) => regions.indexOf(region) !== index);
  if (duplicated.length > 0) {
    throw new ServiceValidationError(
      `Duplicate regions: ${[...new Set(duplicated)].join(", ")}`,
      400
    );
  }
}

function sameList(a: string[], b: string[]) {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}
