import { Prisma, type TaskSchedule } from "@trigger.dev/database";
import cronstrue from "cronstrue";
import { nanoid } from "nanoid";
import { generateFriendlyId } from "../friendlyIdentifiers";
import { type UpsertSchedule } from "../schedules";
import { BaseService, ServiceValidationError } from "./baseService.server";
import { CheckScheduleService } from "./checkSchedule.server";
import { scheduleEngine } from "../scheduleEngine.server";
import {
  calculateNextScheduleRunTimes,
  formatResolvedScheduleWindow,
  normalizeScheduleWindow,
} from "../scheduleWindow.server";
import { newScheduleDefaultWindowSeconds } from "../scheduleDefaultWindow.server";
import { lockScheduleForRunTokenMutation, scheduleWhereClause } from "~/models/schedules.server";
import { $transaction } from "~/db.server";
import { env } from "~/env.server";
import {
  assertCronMeetsFreeMinimum,
  resolvePlanState,
  resolveMinimumWindowOnUpdate,
} from "../freeSchedulePolicy.server";

export type UpsertTaskScheduleServiceOptions = UpsertSchedule;

/** The message a create-only call fails with when the deduplication key is already taken. */
const DEDUPLICATION_KEY_TAKEN = "A schedule with this deduplication key already exists";
/** A unique violation on the project's deduplication key, not on any other unique column. */
function isDeduplicationKeyConflict(error: unknown) {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") {
    return false;
  }
  return targetsDeduplicationKey(error.meta?.target);
}

/**
 * Whether a unique violation's target names the deduplication key. The pg driver adapter can
 * report quoted column names or a constraint name, so each entry is matched by substring.
 */
function targetsDeduplicationKey(target: unknown) {
  return (Array.isArray(target) ? target : [target]).some((field) =>
    String(field ?? "").includes("deduplicationKey")
  );
}

const SCHEDULE_CHANGED = "The schedule was changed by another request. Fetch it again and retry.";

type InstanceWithEnvironment = Prisma.TaskScheduleInstanceGetPayload<{
  include: {
    environment: {
      include: {
        orgMember: {
          include: {
            user: true;
          };
        };
      };
    };
  };
}>;

export class UpsertTaskScheduleService extends BaseService {
  public async call(
    projectId: string,
    schedule: UpsertTaskScheduleServiceOptions,
    /**
     * `createOnly`: never update; a taken deduplication key fails with a 409 instead.
     * `revision`: update only while the locked schedule's `updatedAt` is still this; else a 409.
     */
    options?: {
      runTokenEnvironmentId?: string;
      createOnly?: boolean;
      revision?: Date;
      active?: boolean;
    }
  ) {
    if (
      options?.runTokenEnvironmentId !== undefined &&
      (schedule.environments.length !== 1 ||
        schedule.environments[0] !== options.runTokenEnvironmentId)
    ) {
      throw new ServiceValidationError("Run tokens can only manage schedules in their environment");
    }

    if (options?.createOnly && schedule.deduplicationKey) {
      const taken = await this._prisma.taskSchedule.findFirst({
        where: { projectId, deduplicationKey: schedule.deduplicationKey },
        select: { id: true },
      });
      if (taken) throw new ServiceValidationError(DEDUPLICATION_KEY_TAKEN, 409);
    }

    //this throws errors if the schedule is invalid
    const checkSchedule = new CheckScheduleService(this._prisma);
    await checkSchedule.call(projectId, schedule, schedule.environments);

    const project = await this._prisma.project.findFirst({
      where: { id: projectId },
      select: {
        organizationId: true,
      },
    });

    if (!project) {
      throw new ServiceValidationError("Project not found");
    }

    const context = { organizationId: project.organizationId };
    if (!options) return this.#call(projectId, schedule, context);

    const instanceIds: string[] = [];
    let createdRevision: Date | undefined;
    const result = await $transaction(
      this._prisma,
      async (tx) => {
        const upserted = await new UpsertTaskScheduleService(tx).#call(
          projectId,
          schedule,
          context,
          options.runTokenEnvironmentId,
          async (instanceId) => {
            instanceIds.push(instanceId);
          },
          options.createOnly,
          options.revision,
          options.active
        );
        if (options.createOnly) {
          const created = await tx.taskSchedule.findFirst({
            where: { projectId, friendlyId: upserted.id },
            select: { updatedAt: true },
          });
          createdRevision = created?.updatedAt;
        }
        return upserted;
      },
      { isolationLevel: "ReadCommitted" }
    );
    if (!result) throw new ServiceValidationError("Failed to create or update schedule");

    // The engine reads through its own connection, so register only after commit.
    try {
      for (const instanceId of instanceIds) {
        await scheduleEngine.registerNextTaskScheduleInstance({ instanceId });
      }
    } catch (error) {
      if (createdRevision) {
        await this._prisma.taskSchedule.deleteMany({
          where: { projectId, friendlyId: result.id, updatedAt: createdRevision },
        });
      }
      throw error;
    }
    return result;
  }

  async #call(
    projectId: string,
    schedule: UpsertTaskScheduleServiceOptions,
    context: { organizationId: string },
    runTokenEnvironmentId?: string,
    registerInstance: (instanceId: string) => Promise<unknown> = (instanceId) =>
      scheduleEngine.registerNextTaskScheduleInstance({ instanceId }),
    createOnly = false,
    revision?: Date,
    active = true
  ) {
    const deduplicationKey =
      typeof schedule.deduplicationKey === "string" && schedule.deduplicationKey !== ""
        ? schedule.deduplicationKey
        : nanoid(24);

    let existingSchedule = schedule.friendlyId
      ? await this._prisma.taskSchedule.findFirst({
          where: scheduleWhereClause(projectId, schedule.friendlyId),
        })
      : await this._prisma.taskSchedule.findFirst({
          where: {
            projectId,
            deduplicationKey,
          },
        });

    if (existingSchedule && createOnly) {
      throw new ServiceValidationError(DEDUPLICATION_KEY_TAKEN, 409);
    }

    if (existingSchedule && !schedule.friendlyId) {
      const instances = await this._prisma.taskScheduleInstance.findMany({
        where: { taskScheduleId: existingSchedule.id },
        select: { environmentId: true },
      });
      if (instances.some((instance) => !schedule.environments.includes(instance.environmentId))) {
        throw new ServiceValidationError(
          "A schedule with this deduplication key already exists in another environment of this project. Use a different deduplication key."
        );
      }
    }

    if (revision !== undefined) {
      // A revision is checked under the run-token row lock; without it the check could not hold.
      if (!runTokenEnvironmentId) {
        throw new Error("A schedule revision can only be checked with a run-token environment");
      }
      // The approved schedule is gone: never fall through to creating a new one.
      if (!existingSchedule) throw new ServiceValidationError(SCHEDULE_CHANGED, 409);
    }

    if (existingSchedule && runTokenEnvironmentId) {
      existingSchedule = await lockScheduleForRunTokenMutation(
        this._prisma,
        projectId,
        existingSchedule.friendlyId,
        runTokenEnvironmentId
      );
      if (!existingSchedule) {
        throw new ServiceValidationError("Schedule not found or shared with another environment");
      }
    }

    if (
      revision !== undefined &&
      existingSchedule &&
      existingSchedule.updatedAt.getTime() !== revision.getTime()
    ) {
      throw new ServiceValidationError(SCHEDULE_CHANGED, 409);
    }

    let result;
    if (existingSchedule) {
      if (existingSchedule.type === "DECLARATIVE") {
        throw new ServiceValidationError("Cannot update a declarative schedule");
      }
      result = await this.#updateExistingSchedule(
        existingSchedule,
        schedule,
        context.organizationId,
        registerInstance
      );
    } else {
      const create = this.#createNewSchedule(
        schedule,
        projectId,
        deduplicationKey,
        newScheduleDefaultWindowSeconds(),
        registerInstance,
        active
      );
      // A concurrent create with the same key commits first: the unique key makes this insert fail.
      result = createOnly
        ? await create.catch((error: unknown) => {
            if (isDeduplicationKeyConflict(error)) {
              throw new ServiceValidationError(DEDUPLICATION_KEY_TAKEN, 409);
            }
            throw error;
          })
        : await create;
    }

    if (!result) {
      throw new ServiceValidationError("Failed to create or update schedule");
    }

    const { scheduleRecord } = result;

    const instances = await this._prisma.taskScheduleInstance.findMany({
      where: {
        taskScheduleId: scheduleRecord.id,
        environmentId: runTokenEnvironmentId,
      },
      include: {
        environment: {
          include: {
            orgMember: {
              include: {
                user: true,
              },
            },
          },
        },
      },
    });

    return this.#createReturnObject(scheduleRecord, instances, schedule.environments[0]);
  }

  async #createNewSchedule(
    options: UpsertTaskScheduleServiceOptions,
    projectId: string,
    deduplicationKey: string,
    defaultWindowDurationSeconds: number | null,
    registerInstance: (instanceId: string) => Promise<unknown>,
    active: boolean
  ) {
    const scheduleRecord = await this._prisma.taskSchedule.create({
      data: {
        active,
        projectId,
        friendlyId: generateFriendlyId("sched"),
        taskIdentifier: options.taskIdentifier,
        deduplicationKey,
        userProvidedDeduplicationKey:
          options.deduplicationKey !== undefined && options.deduplicationKey !== "",
        generatorExpression: options.cron,
        generatorDescription: cronstrue.toString(options.cron),
        timezone: options.timezone ?? "UTC",
        externalId: options.externalId ? options.externalId : undefined,
        ...normalizeScheduleWindow(options.window),
        defaultWindowDurationSeconds,
      },
    });

    //create the instances (links to environments)
    for (const environmentId of options.environments) {
      const instance = await this._prisma.taskScheduleInstance.create({
        data: {
          taskScheduleId: scheduleRecord.id,
          environmentId,
          projectId,
        },
        include: {
          environment: {
            include: {
              orgMember: {
                include: {
                  user: true,
                },
              },
            },
          },
        },
      });

      await registerInstance(instance.id);
    }

    return { scheduleRecord };
  }

  async #updateExistingSchedule(
    existingSchedule: TaskSchedule,
    options: UpsertTaskScheduleServiceOptions,
    organizationId: string,
    registerInstance: (instanceId: string) => Promise<unknown>
  ) {
    const minimumResolution = resolveMinimumWindowOnUpdate(
      existingSchedule.minimumWindowDurationSeconds === null
        ? "unknown"
        : await resolvePlanState(organizationId),
      existingSchedule.minimumWindowDurationSeconds
    );

    if (minimumResolution.enforce && minimumResolution.minimumWindowDurationSeconds !== null) {
      assertCronMeetsFreeMinimum({
        cron: options.cron,
        timezone: options.timezone,
        minimumWindowDurationSeconds: minimumResolution.minimumWindowDurationSeconds,
        scheduleType: "IMPERATIVE",
      });
    }

    // find the existing instances
    const existingInstances = await this._prisma.taskScheduleInstance.findMany({
      where: {
        taskScheduleId: existingSchedule.id,
      },
      include: {
        environment: {
          include: {
            orgMember: {
              include: {
                user: true,
              },
            },
          },
        },
      },
    });

    const scheduleRecord = await this._prisma.taskSchedule.update({
      where: {
        id: existingSchedule.id,
      },
      data: {
        generatorExpression: options.cron,
        generatorDescription: cronstrue.toString(options.cron),
        timezone: options.timezone ?? "UTC",
        externalId: options.externalId ? options.externalId : null,
        minimumWindowDurationSeconds: minimumResolution.minimumWindowDurationSeconds,
        ...normalizeScheduleWindow(options.window),
      },
    });

    // Updates preserve the captured default; omitting the explicit window falls back to it.
    const scheduleHasChanged =
      scheduleRecord.generatorExpression !== existingSchedule.generatorExpression ||
      scheduleRecord.timezone !== existingSchedule.timezone ||
      scheduleRecord.windowDurationSeconds !== existingSchedule.windowDurationSeconds ||
      scheduleRecord.windowPercentage !== existingSchedule.windowPercentage ||
      // Clearing the minimum changes the effective range.
      scheduleRecord.minimumWindowDurationSeconds !== existingSchedule.minimumWindowDurationSeconds;

    // create the new instances
    const newInstances: InstanceWithEnvironment[] = [];
    const updatingInstances: InstanceWithEnvironment[] = [];

    for (const environmentId of options.environments) {
      const existingInstance = existingInstances.find((i) => i.environmentId === environmentId);

      if (existingInstance) {
        // Update the existing instance
        updatingInstances.push(existingInstance);
      } else {
        // Create a new instance
        const instance = await this._prisma.taskScheduleInstance.create({
          data: {
            taskScheduleId: scheduleRecord.id,
            environmentId,
            projectId: existingSchedule.projectId,
          },
          include: {
            environment: {
              include: {
                orgMember: {
                  include: {
                    user: true,
                  },
                },
              },
            },
          },
        });

        newInstances.push(instance);
      }
    }

    // find the instances that need to be removed
    const instancesToDeleted = existingInstances.filter(
      (i) => !options.environments.includes(i.environmentId)
    );

    // delete the instances no longer selected
    for (const instance of instancesToDeleted) {
      await this._prisma.taskScheduleInstance.delete({
        where: {
          id: instance.id,
        },
      });
    }

    for (const instance of newInstances) {
      // Register the new task schedule instances
      await registerInstance(instance.id);
    }

    if (scheduleHasChanged) {
      for (const instance of updatingInstances) {
        // Update the existing task schedule instances
        await registerInstance(instance.id);
      }
    }

    return { scheduleRecord };
  }

  #createReturnObject(
    taskSchedule: TaskSchedule,
    instances: InstanceWithEnvironment[],
    environmentId: string
  ) {
    const instance = instances.find((instance) => instance.environmentId === environmentId);
    if (!instance) {
      throw new ServiceValidationError("Failed to find the schedule instance");
    }

    const [nextRun] = calculateNextScheduleRunTimes({
      cron: taskSchedule.generatorExpression,
      timezone: taskSchedule.timezone,
      deduplicationKey: taskSchedule.deduplicationKey,
      environmentId: instance.environmentId,
      schedulePhase: instance.schedulePhase,
      phaseSecret: env.SCHEDULE_PHASE_SEED,
      windowDurationSeconds: taskSchedule.windowDurationSeconds,
      windowPercentage: taskSchedule.windowPercentage,
      defaultWindowDurationSeconds: taskSchedule.defaultWindowDurationSeconds,
      minimumWindowDurationSeconds: taskSchedule.minimumWindowDurationSeconds,
    });

    return {
      id: taskSchedule.friendlyId,
      type: taskSchedule.type,
      task: taskSchedule.taskIdentifier,
      active: taskSchedule.active,
      externalId: taskSchedule.externalId,
      deduplicationKey: taskSchedule.userProvidedDeduplicationKey
        ? taskSchedule.deduplicationKey
        : undefined,
      cron: taskSchedule.generatorExpression,
      cronDescription: taskSchedule.generatorDescription,
      timezone: taskSchedule.timezone,
      window: formatResolvedScheduleWindow(taskSchedule).window,
      nextRun: nextRun.nominalAt,
      nextRunEffectiveAt: nextRun.effectiveAt,
      appliedSchedulePolicy:
        taskSchedule.minimumWindowDurationSeconds !== null
          ? {
              minimumWindowSeconds: taskSchedule.minimumWindowDurationSeconds,
              reason: "free_schedule" as const,
            }
          : undefined,
      environments: instances.map((instance) => ({
        id: instance.environment.id,
        shortcode: instance.environment.shortcode,
        type: instance.environment.type,
        userName:
          instance.environment.orgMember?.user.displayName ??
          instance.environment.orgMember?.user.name ??
          undefined,
      })),
    };
  }
}
