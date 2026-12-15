import { type FinalizeDeploymentRequestBody, machineNameOf } from "@trigger.dev/core/v3/schemas";
import type { AuthenticatedEnvironment } from "~/services/apiAuth.server";
import { logger } from "~/services/logger.server";
import { updateEnvConcurrencyLimits } from "../runQueue.server";
import { PerformDeploymentAlertsService } from "./alerts/performDeploymentAlerts.server";
import { BaseService, ServiceValidationError } from "./baseService.server";
import { ChangeCurrentDeploymentService } from "./changeCurrentDeployment.server";
import { projectPubSub } from "./projectPubSub.server";
import { FailDeploymentService } from "./failDeployment.server";
import { TimeoutDeploymentService } from "./timeoutDeployment.server";
import { DeploymentService } from "./deployment.server";
import { recordDeploymentFinished } from "./recordDeploymentFinished.server";
import { engine } from "../runEngine.server";
import { tryCatch } from "@trigger.dev/core";
import { externalDeploymentCacheInstance } from "~/services/externalDeploymentCacheInstance.server";
import type { PrismaClientOrTransaction } from "~/db.server";
import { queueDeploymentCheck } from "../deploymentChecksWorker.server";
import { refusalWithReview, type RefusalReviewOptions } from "../deploymentReview.server";
import {
  DEPLOYMENT_CHECK_UNAVAILABLE_MESSAGE,
  gateDeployment,
  type DeploymentGateResult,
} from "../deploymentChecks.server";
import { computeOnlyEnabled, loadOrgFeatureFlags } from "~/v3/computeOnlyFlag.server";
import type { DeploymentTemplateSummary } from "../deploymentTelemetry";

const MISSING_TEMPLATE_MESSAGE =
  "This deploy couldn't be completed. Try deploying again, or contact support if it keeps failing.";

export class FinalizeDeploymentService extends BaseService {
  constructor(
    prisma?: PrismaClientOrTransaction,
    private readonly queueCheck: (
      deploymentId: string,
      machineIds: string[],
      options: { wentLive: boolean }
    ) => Promise<void> = queueDeploymentCheck,
    private readonly gate: typeof gateDeployment = gateDeployment
  ) {
    super(prisma);
  }

  public async call(
    authenticatedEnv: AuthenticatedEnvironment,
    id: string,
    body: FinalizeDeploymentRequestBody,
    /**
     * The org's `featureFlags` read from the primary, when the caller already did. Not the
     * authenticated env's copy, which comes from a replica that can miss a just-set `computeOnly`.
     */
    primaryOrgFeatureFlags?: unknown,
    /**
     * The finalize-time result, when the caller already ran it. Left out, it runs here.
     */
    gated?: DeploymentGateResult,
    template: DeploymentTemplateSummary = { mode: "none", outcome: "none" }
  ) {
    const deployment = await this._prisma.workerDeployment.findFirst({
      where: {
        friendlyId: id,
        environmentId: authenticatedEnv.id,
      },
      include: {
        worker: {
          include: {
            tasks: true,
            project: { select: { secretProxyEnabled: true } },
          },
        },
        machines: { select: { machineId: true, imageReference: true, templateKey: true } },
      },
    });

    if (!deployment) {
      logger.error("Worker deployment not found", { id });
      return;
    }

    if (!deployment.worker) {
      logger.error("Worker deployment does not have a worker", { id });

      const failService = new FailDeploymentService();
      await failService.call(
        authenticatedEnv,
        deployment.friendlyId,
        {
          error: {
            name: "MissingWorker",
            message: "Deployment does not have a worker",
          },
        },
        template
      );

      throw new ServiceValidationError("Worker deployment does not have a worker");
    }

    if (deployment.status === "DEPLOYED") {
      logger.debug("Worker deployment is already deployed", { id });

      return deployment;
    }

    if (deployment.status !== "DEPLOYING") {
      logger.error("Worker deployment is not in DEPLOYING status", { id });
      throw new ServiceValidationError("Worker deployment is not in DEPLOYING status");
    }

    const orgFeatureFlags =
      primaryOrgFeatureFlags === undefined
        ? await loadOrgFeatureFlags(this._prisma, authenticatedEnv.organizationId)
        : primaryOrgFeatureFlags;

    // Sandbox tasks, compute-only orgs and secret proxy projects run only on microVMs, so a deployment
    // without a template cannot serve them.
    const sandboxTask = deployment.worker.tasks.find((task) => task.executionMode === "SANDBOX");
    const secretProxyProject = deployment.worker.project.secretProxyEnabled;
    const computeOnly = computeOnlyEnabled(orgFeatureFlags) || secretProxyProject;
    if (!deployment.templateKey && (sandboxTask || computeOnly || template.mode === "require")) {
      const error = sandboxTask
        ? {
            name: "MissingComputeTemplate",
            message: `Sandbox task "${sandboxTask.slug}" needs microVM compute, but this deployment has no compute template.`,
          }
        : secretProxyProject
          ? {
              name: "MissingComputeTemplate",
              message:
                "This project uses the secret proxy, which needs microVM compute, but this deployment has no compute template.",
            }
          : { name: "DeploymentFailed", message: MISSING_TEMPLATE_MESSAGE };
      if (!sandboxTask && !secretProxyProject) {
        // The reason stays in the log: the user only learns what to do next.
        logger.warn("Finalize refused: deployment has no template", {
          organizationId: authenticatedEnv.organizationId,
          deploymentId: deployment.id,
          reason: computeOnly ? "compute-only" : "template-required",
        });
      }
      await new FailDeploymentService(this._prisma).call(
        authenticatedEnv,
        deployment.friendlyId,
        {
          error,
        },
        template
      );
      throw new ServiceValidationError(error.message);
    }

    const machineImageError = missingMachineImage(
      deployment.machines,
      deployment.worker.tasks,
      computeOnly
    );
    if (machineImageError) {
      await failRefusedDeployment(
        this._prisma,
        authenticatedEnv,
        deployment.friendlyId,
        {
          name: "MissingMachineImage",
          message: machineImageError,
        },
        template
      );
    }

    // The finalize-time step, on every route.
    const gate =
      gated ??
      (await this.gate(
        {
          id: deployment.id,
          friendlyId: deployment.friendlyId,
          imageReference: deployment.imageReference,
          type: deployment.type,
          organizationId: authenticatedEnv.organizationId,
          projectRef: authenticatedEnv.project.externalRef,
          machineImages: deployment.machines,
        },
        body.imageDigest
      ));
    if (gate.kind === "refuse") {
      await failRefusedDeployment(
        this._prisma,
        authenticatedEnv,
        deployment.friendlyId,
        gate.error,
        template
      );
    }
    // An overlapping finalize may have stored machine images after the gate ran, also while a
    // deploy that went live on the gate wait was waiting. A route that ran the gate first read them
    // after it, above; when the gate ran here, they are read again now.
    if (gate.kind === "proceed" && "machineImageReferences" in gate) {
      const stored = gated
        ? deployment.machines
        : await this._prisma.workerDeploymentMachine.findMany({
            where: { deploymentId: deployment.id },
            select: { imageReference: true },
          });
      if (
        !sameReferences(
          gate.machineImageReferences,
          stored.map((machine) => machine.imageReference)
        )
      ) {
        logger.warn("Finalize refused: machine images changed after the deployment check", {
          deploymentId: deployment.id,
        });
        await failRefusedDeployment(
          this._prisma,
          authenticatedEnv,
          deployment.friendlyId,
          {
            name: "DeploymentFailed",
            message: DEPLOYMENT_CHECK_UNAVAILABLE_MESSAGE,
          },
          template
        );
      }
    }

    // The resolved digest when the gate or the digest check gives one, else the client's.
    const imageDigest =
      gate.kind === "proceed" && gate.imageDigest
        ? gate.imageDigest
        : validatedImageDigest(body.imageDigest);
    const deployedAt = new Date();
    // Without an image reference there is nothing to pin, and no "null@sha256:..." reference.
    const pinnedDigest = deployment.imageReference ? imageDigest : undefined;
    const imageReference = pinnedDigest
      ? `${deployment.imageReference}@${pinnedDigest}`
      : deployment.imageReference;

    // Guarded: stops a concurrent transition (e.g. a late timeout) from double-committing
    const [updatedDeployment] = await this._prisma.workerDeployment.updateManyAndReturn({
      where: {
        id: deployment.id,
        status: "DEPLOYING",
      },
      data: {
        status: "DEPLOYED",
        deployedAt,
        // Only add the digest, if any
        imageReference: pinnedDigest ? imageReference : undefined,
      },
      select: { templateKey: true },
    });

    if (!updatedDeployment) {
      logger.warn("Worker deployment left DEPLOYING concurrently, skipping finalize", {
        id: deployment.id,
      });
      throw new ServiceValidationError("Worker deployment is not in DEPLOYING status");
    }

    // Queue the follow-up check unless it already ran. One that went live on the gate wait is
    // checked as gated whatever the settings say by then.
    if (!(gate.kind === "proceed" && gate.checked)) {
      void this.queueCheck(
        deployment.id,
        deployment.machines.map((machine) => machine.machineId),
        { wentLive: "wentLive" in gate && gate.wentLive === true }
      );
    }

    const finalizedDeployment = {
      ...deployment,
      templateKey: updatedDeployment.templateKey,
      status: "DEPLOYED" as const,
      deployedAt,
      imageReference,
    };

    recordDeploymentFinished({
      status: "DEPLOYED",
      deployment: finalizedDeployment,
      template,
      environment: {
        organizationId: authenticatedEnv.organizationId,
        organizationSlug: authenticatedEnv.organization.slug,
        projectId: authenticatedEnv.projectId,
        projectName: authenticatedEnv.project.name,
        projectRef: authenticatedEnv.project.externalRef,
        environmentId: authenticatedEnv.id,
        environmentType: authenticatedEnv.type,
      },
    });

    const deploymentService = new DeploymentService();
    await deploymentService
      .appendToEventLog(authenticatedEnv.project, finalizedDeployment, [
        {
          type: "finalized",
          data: {
            result: "succeeded",
          },
        },
      ])
      .orTee((error) => {
        logger.error("Failed to append finalized deployment event to event log", { error });
      });

    await TimeoutDeploymentService.dequeue(deployment.id, this._prisma);

    if (typeof body.skipPromotion === "undefined" || !body.skipPromotion) {
      const promotionService = new ChangeCurrentDeploymentService(this._prisma);

      await promotionService.call(finalizedDeployment, "promote", {
        organizationFeatureFlags: orgFeatureFlags,
      });
    }

    try {
      //send a notification that a new worker has been created
      await projectPubSub.publish(
        `project:${authenticatedEnv.projectId}:env:${authenticatedEnv.id}`,
        "WORKER_CREATED",
        {
          environmentId: authenticatedEnv.id,
          environmentType: authenticatedEnv.type,
          createdAt: authenticatedEnv.createdAt,
          taskCount: deployment.worker.tasks.length,
          type: "deployed",
        }
      );

      await updateEnvConcurrencyLimits(authenticatedEnv, undefined, this._prisma);
    } catch (err) {
      logger.error("Failed to publish WORKER_CREATED event", { err });
    }

    if (deployment.externalId) {
      const [cacheError] = await tryCatch(
        externalDeploymentCacheInstance.setIfNewer(authenticatedEnv.id, deployment.externalId, {
          workerId: deployment.worker.id,
          version: deployment.worker.version,
          sdkVersion: deployment.worker.sdkVersion ?? "",
          cliVersion: deployment.worker.cliVersion ?? "",
        })
      );

      if (cacheError) {
        logger.error("Error caching external deployment resolution", { error: cacheError });
      }
    }

    if (deployment.worker.engine === "V2") {
      const [schedulePendingVersionsError] = await tryCatch(
        engine.scheduleEnqueueRunsForBackgroundWorker(deployment.worker.id)
      );

      if (schedulePendingVersionsError) {
        logger.error("Error scheduling pending versions", {
          error: schedulePendingVersionsError,
        });
      }
    }

    await PerformDeploymentAlertsService.enqueue(deployment.id);

    return finalizedDeployment;
  }
}

/**
 * Fails a refused deployment with its generic message, and throws it for the client. A refusal of
 * an org that billing says pays links to the review page instead of asking for support.
 */
export async function failRefusedDeployment(
  prisma: PrismaClientOrTransaction,
  authenticatedEnv: AuthenticatedEnvironment,
  deploymentFriendlyId: string,
  error: { name: string; message: string },
  template: DeploymentTemplateSummary,
  review?: RefusalReviewOptions
): Promise<never> {
  const shown = await refusalWithReview(
    error,
    { friendlyId: deploymentFriendlyId, organizationId: authenticatedEnv.organizationId },
    review
  );
  const failed = await new FailDeploymentService(prisma).call(
    authenticatedEnv,
    deploymentFriendlyId,
    { error: shown },
    template
  );
  if (failed) throw new ServiceValidationError(shown.message);
  // Already final: canceled while it was checked (no link: it would lead nowhere), or failed by an
  // overlapping finalize, whose stored error the client gets too.
  const stored = await prisma.workerDeployment.findFirst({
    where: { friendlyId: deploymentFriendlyId },
    select: { errorData: true },
  });
  const storedError = stored?.errorData as { message?: unknown; reviewOffered?: unknown } | null;
  throw new ServiceValidationError(
    storedError?.reviewOffered === true && typeof storedError.message === "string"
      ? storedError.message
      : error.message
  );
}

function sameReferences(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((reference) => b.includes(reference));
}

/** Why a task on a named machine could not run on this deployment, if it could not. */
function missingMachineImage(
  machines: { machineId: string; templateKey: string | null }[],
  tasks: { slug: string; machineConfig: unknown; executionMode: string }[],
  computeOnly: boolean
): string | undefined {
  for (const task of tasks) {
    const machineName = machineNameOf(task.machineConfig);
    if (!machineName) {
      continue;
    }
    const image = machines.find((machine) => machine.machineId === machineName);
    if (!image) {
      return `Task "${task.slug}" runs on machine "${machineName}", which this deployment did not build. Deploy with --native-build or --local-build.`;
    }
    if (!image.templateKey && (task.executionMode === "SANDBOX" || computeOnly)) {
      return `Task "${task.slug}" needs microVM compute, but machine "${machineName}" has no compute template.`;
    }
  }
}

function validatedImageDigest(imageDigest?: string): string | undefined {
  if (!imageDigest) {
    return;
  }

  if (!/^sha256:[a-f0-9]{64}$/.test(imageDigest.trim())) {
    logger.error("Invalid image digest", { imageDigest });
    return;
  }

  return imageDigest.trim();
}
