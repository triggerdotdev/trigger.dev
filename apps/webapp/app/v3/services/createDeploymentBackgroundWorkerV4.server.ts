import type { CreateBackgroundWorkerRequestBody } from "@trigger.dev/core/v3";
import type { DeploymentAccessController } from "@trigger.dev/plugins";
import { logger, needsNodeRuntimeUpdate, tryCatch } from "@trigger.dev/core/v3";
import { type PrismaClientOrTransaction, type WorkerDeployment } from "@trigger.dev/database";
import type { AuthenticatedEnvironment } from "~/services/apiAuth.server";
import { type TaskMetadataCache } from "~/services/taskMetadataCache.server";
import { taskMetadataCacheInstance } from "~/services/taskMetadataCacheInstance.server";
import { BaseService, ServiceValidationError } from "./baseService.server";
import {
  createBackgroundFiles,
  createWorkerResources,
  syncDeclarativeSchedules,
  syncDeclarativeWebhooks,
  type BackgroundWorkerWithWarnings,
  validateSandboxTask,
  validateWorkerConcurrencyDeclarations,
} from "./createBackgroundWorker.server";
import { findOrCreateBackgroundWorker } from "./createDeploymentBackgroundWorkerV4/findOrCreateBackgroundWorker.server";
import { TimeoutDeploymentService } from "./timeoutDeployment.server";
import { checkDeployAccess, deniedMessage } from "../deploymentAccess.server";
import { acceptedCliVersion } from "../cliVersion";
import { checkCliVersion, UNSUPPORTED_CLI_VERSION_ERROR } from "../cliVersionPolicy.server";
import { deployCliVersionPolicy } from "../cliVersionPolicyInstance.server";
import { assertSourceFilesWithinLimits } from "../workerSourceFiles.server";
import { announceDeploymentFailure } from "./failDeployment.server";
import { env } from "~/env.server";
import { webhookPrisma } from "~/db.server";
import { DeploymentService } from "./deployment.server";
import {
  captureDeploymentIndex,
  getDeploymentIndexStore,
  type DeploymentIndexStore,
} from "../deploymentIndex.server";

export class CreateDeploymentBackgroundWorkerServiceV4 extends BaseService {
  private readonly _taskMetaCache: TaskMetadataCache;
  private readonly _deploymentIndexStore: DeploymentIndexStore | undefined;
  private readonly _deploymentAccess: DeploymentAccessController | null | undefined;
  private readonly _cliVersionPolicy: typeof deployCliVersionPolicy;

  constructor(
    prisma?: PrismaClientOrTransaction,
    replica?: PrismaClientOrTransaction,
    taskMetaCache: TaskMetadataCache = taskMetadataCacheInstance,
    deploymentIndexStore: DeploymentIndexStore | undefined = getDeploymentIndexStore(),
    // Tests inject the access controller; production loads the plugin.
    deploymentAccess?: DeploymentAccessController | null,
    cliVersionPolicy: typeof deployCliVersionPolicy = deployCliVersionPolicy
  ) {
    super(prisma, replica);
    this._taskMetaCache = taskMetaCache;
    this._deploymentIndexStore = deploymentIndexStore;
    this._deploymentAccess = deploymentAccess;
    this._cliVersionPolicy = cliVersionPolicy;
  }

  public async call(
    environment: AuthenticatedEnvironment,
    deploymentId: string,
    body: CreateBackgroundWorkerRequestBody
  ): Promise<BackgroundWorkerWithWarnings | undefined> {
    return this.traceWithEnv("call", environment, async (span) => {
      span.setAttribute("deploymentId", deploymentId);

      const { buildPlatform, targetPlatform } = body;

      if (buildPlatform) {
        span.setAttribute("buildPlatform", buildPlatform);
      }
      if (targetPlatform) {
        span.setAttribute("targetPlatform", targetPlatform);
      }

      const deployment = await this._prisma.workerDeployment.findFirst({
        where: {
          friendlyId: deploymentId,
          environmentId: environment.id,
        },
      });

      if (!deployment) {
        logger.warn("createDeploymentBackgroundWorker: deployment not found", {
          deploymentId,
          environmentId: environment.id,
          projectId: environment.projectId,
        });
        return;
      }

      deployment.cliVersion ??= acceptedCliVersion(body.metadata.cliPackageVersion) ?? null;

      /**
       * Reject invalid concurrency declarations before any worker rows exist. Queue
       * rows and their engine limit keys are per-environment, so a mid-creation
       * failure would leave the running version's limits already mutated.
       */
      try {
        validateWorkerConcurrencyDeclarations(body.metadata);
        body.metadata.tasks.forEach((task) => validateSandboxTask(task, environment));
        await assertSourceFilesWithinLimits(body.metadata.sourceFiles);
      } catch (validationError) {
        if (validationError instanceof ServiceValidationError) {
          logger.warn("Invalid worker declarations", {
            error: validationError.message,
          });
          await this.#failBackgroundWorkerDeployment(deployment, validationError, environment);
        }
        throw validationError;
      }

      // Handle multi-platform builds
      const deploymentPlatforms = deployment.imagePlatform?.split(",") ?? [];
      if (deploymentPlatforms.length > 1) {
        span.setAttribute("deploymentPlatforms", deploymentPlatforms.join(","));

        // We will only create a background worker for the first platform
        const firstPlatform = deploymentPlatforms[0];

        if (targetPlatform && firstPlatform !== targetPlatform) {
          throw new ServiceValidationError(
            `Ignoring target platform ${targetPlatform} for multi-platform deployment ${deployment.imagePlatform}`,
            400
          );
        }
      }

      // Late-retry idempotency: if a worker was registered by a prior fully-
      // successful attempt and the deployment already moved past BUILDING, return
      // that worker so the CLI can finalize instead of seeing a 5xx.
      if (deployment.workerId) {
        const linkedWorker = await this._prisma.backgroundWorker.findFirst({
          where: { id: deployment.workerId },
        });
        if (linkedWorker) {
          return { ...linkedWorker, warnings: [] };
        }
      }

      if (deployment.status !== "BUILDING") {
        logger.warn("createDeploymentBackgroundWorker: deployment not in BUILDING state", {
          deploymentId,
          deploymentStatus: deployment.status,
          environmentId: environment.id,
          projectId: environment.projectId,
        });
        return;
      }

      const builtWith = body.metadata.cliPackageVersion;
      const { verdict, rejection } = checkCliVersion({
        policy: this._cliVersionPolicy(environment.organization),
        version: builtWith,
        createdAt: deployment.createdAt,
        rootless: environment.apiKey === null,
        stage: "register_worker",
      });
      if (verdict === "unknown") {
        logger.warn("Worker upload has no valid CLI version, skipping the CLI version check", {
          deploymentId: deployment.id,
          cliPackageVersion: builtWith?.slice(0, 128),
        });
      }
      if (rejection) {
        const serviceError = new ServiceValidationError(rejection);
        serviceError.name = UNSUPPORTED_CLI_VERSION_ERROR;
        await this.#failBackgroundWorkerDeployment(deployment, serviceError, environment);
        throw serviceError;
      }

      // The task count is only known here. A refusal fails the deployment the way other
      // definitive validation failures do, so the CLI prints the reason at once.
      const access = await checkDeployAccess(
        {
          stage: "register_worker",
          organizationId: environment.organization.id,
          projectId: environment.project.id,
          environmentId: environment.id,
          deploymentId: deployment.id,
          taskCount: body.metadata.tasks.length,
        },
        { controller: this._deploymentAccess }
      );
      if (!access.allowed) {
        const serviceError = new ServiceValidationError(deniedMessage(access));
        await this.#failBackgroundWorkerDeployment(deployment, serviceError, environment);
        throw serviceError;
      }

      const [indexError, indexReference] = await tryCatch(
        captureDeploymentIndex(
          environment,
          deployment,
          body,
          this._deploymentIndexStore,
          this._prisma
        )
      );

      if (indexError) {
        logger.error("Error storing deployment index", {
          error: indexError,
          deploymentId,
          environmentId: environment.id,
        });

        const serviceError = new ServiceValidationError(
          "Failed to store the deployment index, so this deployment failed. Deploy again to retry."
        );

        await this.#failBackgroundWorkerDeployment(deployment, serviceError, environment);

        throw serviceError;
      }

      const [findOrCreateError, backgroundWorker] = await tryCatch(
        findOrCreateBackgroundWorker(environment, deployment, body, this._prisma)
      );

      if (findOrCreateError) {
        // Definitive failures (e.g. contentHash drift) surface as
        // `ServiceValidationError` — fail the deployment so the operator sees it
        // immediately instead of waiting 8 minutes for the timeout. Transient
        // races throw a plain `Error` and propagate as 5xx without failing.
        if (findOrCreateError instanceof ServiceValidationError) {
          // `#failBackgroundWorkerDeployment` already throws its argument; the
          // outer `throw` covers the non-SVE branch.
          await this.#failBackgroundWorkerDeployment(deployment, findOrCreateError, environment);
        }
        throw findOrCreateError;
      }

      //upgrade the project to engine "V2" if it's not already
      if (environment.project.engine === "V1" && body.engine === "V2") {
        await this._prisma.project.update({
          where: {
            id: environment.project.id,
          },
          data: {
            engine: "V2",
          },
        });
      }

      const [filesError, tasksToBackgroundFiles] = await tryCatch(
        createBackgroundFiles(
          body.metadata.sourceFiles,
          backgroundWorker,
          environment,
          this._prisma
        )
      );

      if (filesError) {
        logger.error("Error creating background worker files", {
          error: filesError,
        });

        const serviceError = new ServiceValidationError("Error creating background worker files");

        await this.#failBackgroundWorkerDeployment(deployment, serviceError, environment);

        throw serviceError;
      }

      const [resourcesError, workerTaskEntries] = await tryCatch(
        createWorkerResources(
          body.metadata,
          backgroundWorker,
          environment,
          this._prisma,
          tasksToBackgroundFiles
        )
      );

      if (resourcesError) {
        if (resourcesError instanceof ServiceValidationError) {
          // Customer-facing config error (e.g. duplicate task ids). Surface the
          // real message to the client via the rethrow.
          logger.warn("Error creating background worker resources", {
            error: resourcesError.message,
          });

          await this.#failBackgroundWorkerDeployment(deployment, resourcesError, environment);
          throw resourcesError;
        }

        logger.error("Error creating background worker resources", {
          error: resourcesError,
        });

        const serviceError = new ServiceValidationError(
          "Error creating background worker resources"
        );

        await this.#failBackgroundWorkerDeployment(deployment, serviceError, environment);

        throw serviceError;
      }

      // V4 build path: worker created but NOT yet promoted to current. Write
      // only the `task-meta:by-worker:{workerId}` keyspace so locked-version
      // triggers against this build hit the cache. Promotion (which writes the
      // env keyspace) happens later via finalizeDeployment → changeCurrentDeployment.
      // Cache calls log+swallow internally, so a Redis blip can't stall the
      // deployment state machine. Empty entries clears stale hashes.
      if (workerTaskEntries) {
        await this._taskMetaCache.populateByWorker(backgroundWorker.id, workerTaskEntries);
      }

      const [schedulesError, scheduleWarnings] = await tryCatch(
        syncDeclarativeSchedules(body.metadata.tasks, backgroundWorker, environment, this._prisma)
      );

      if (schedulesError) {
        if (schedulesError instanceof ServiceValidationError) {
          // Customer schedule config (typically invalid cron). Surface to
          // client via the rethrow; system returns gracefully.
          logger.warn("Error syncing declarative schedules", {
            error: schedulesError.message,
          });

          await this.#failBackgroundWorkerDeployment(deployment, schedulesError, environment);
          throw schedulesError;
        }

        // Wrapping the underlying error into a ServiceValidationError below
        // would otherwise hide it once the SDK-level filter drops SVEs; log at
        // error so the underlying cause stays visible. Mirrors the
        // waitpointCompletionPacket.server.ts pattern from dac9c83bd.
        logger.error("Error syncing declarative schedules", {
          error: schedulesError,
        });

        const serviceError = new ServiceValidationError("Error syncing declarative schedules");

        await this.#failBackgroundWorkerDeployment(deployment, serviceError, environment);

        throw serviceError;
      }

      const [webhooksError] = await tryCatch(
        syncDeclarativeWebhooks(
          {
            endpoints: body.metadata.webhookEndpoints,
            subscribers: body.metadata.webhookSubscribers,
          },
          backgroundWorker,
          environment,
          this._prisma,
          webhookPrisma
        )
      );

      if (webhooksError) {
        logger.error("Error syncing declarative webhooks", { error: webhooksError });

        const serviceError =
          webhooksError instanceof ServiceValidationError
            ? webhooksError
            : new ServiceValidationError("Error syncing declarative webhooks");

        await this.#failBackgroundWorkerDeployment(deployment, serviceError, environment);

        throw serviceError;
      }

      // Guarded BUILDING → DEPLOYING transition. `updateMany` for optimistic concurrency control
      const { count: updatedCount } = await this._prisma.workerDeployment.updateMany({
        where: {
          id: deployment.id,
          status: "BUILDING",
        },
        data: {
          status: "DEPLOYING",
          workerId: backgroundWorker.id,
          builtAt: new Date(),
          type: backgroundWorker.engine === "V2" ? "MANAGED" : "V1",
          // runtime is already set when the deployment is created, we only need to set the version
          runtimeVersion: body.metadata.runtimeVersion,
          cliVersion: deployment.cliVersion,
          ...indexReference,
        },
      });

      if (updatedCount === 0) {
        logger.warn(
          "createDeploymentBackgroundWorker: deployment no longer in BUILDING state, skipping DEPLOYING transition",
          {
            deploymentId,
            environmentId: environment.id,
            projectId: environment.projectId,
          }
        );
        return { ...backgroundWorker, warnings: scheduleWarnings ?? [] };
      }

      await TimeoutDeploymentService.enqueue(
        deployment.id,
        "DEPLOYING",
        "Indexing timed out",
        new Date(Date.now() + env.DEPLOY_TIMEOUT_MS)
      );

      if (needsNodeRuntimeUpdate(body.metadata.runtime, body.metadata.runtimeVersion)) {
        await new DeploymentService(this._prisma, this._replica)
          .appendToEventLog(environment.project, deployment, [
            {
              type: "log",
              data: {
                level: "warn",
                message:
                  'This deployment uses Node.js 21, which is deprecated. Set runtime: "node-24" in trigger.config.ts and deploy again.',
              },
            },
          ])
          .orTee((error) => {
            logger.error("Failed to append Node.js runtime deprecation warning", {
              error,
              deploymentId: deployment.id,
              environmentId: environment.id,
              projectId: environment.projectId,
            });
          });
      }

      return { ...backgroundWorker, warnings: scheduleWarnings ?? [] };
    });
  }

  async #failBackgroundWorkerDeployment(
    deployment: WorkerDeployment,
    error: Error,
    environment: AuthenticatedEnvironment
  ) {
    const failedAt = new Date();
    const errorData = {
      name: error.name,
      message: error.message,
    };

    // Guarded BUILDING → FAILED transition, symmetric with the BUILDING → DEPLOYING
    // transition in `call()`. With idempotent retries, two attempts can run side-by-side;
    // without the predicate, one attempt's failure could downgrade the deployment after
    // the other already flipped it to DEPLOYING, leaving it stuck in FAILED with a worker.
    const { count: updatedCount } = await this._prisma.workerDeployment.updateMany({
      where: {
        id: deployment.id,
        status: "BUILDING",
      },
      data: {
        status: "FAILED",
        failedAt,
        errorData,
        cliVersion: deployment.cliVersion,
      },
    });

    if (updatedCount === 0) {
      logger.warn(
        "failBackgroundWorkerDeployment: deployment moved out of BUILDING during call, skipping FAILED transition",
        {
          deploymentId: deployment.id,
          originalError: error.message,
        }
      );
    } else {
      // Only dequeue the timeout if we actually flipped to FAILED — otherwise a
      // sibling attempt may have just enqueued it as part of a successful
      // BUILDING → DEPLOYING transition.
      await TimeoutDeploymentService.dequeue(deployment.id, this._prisma);

      await announceDeploymentFailure(
        environment,
        { ...deployment, status: "FAILED", failedAt, errorData },
        error.message
      );
    }

    throw error;
  }
}
