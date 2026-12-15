import {
  type BuildRuntime,
  type BuildServerMetadata,
  type InitializeDeploymentRequestBody,
  type ExternalBuildData,
} from "@trigger.dev/core/v3";
import { resolveBuildRuntime } from "@trigger.dev/core/v3/build";
import { customAlphabet } from "nanoid";
import { env } from "~/env.server";
import { type AuthenticatedEnvironment } from "~/services/apiAuth.server";
import cuid from "cuid";
import { type StoredEnvironmentValue } from "~/services/environmentEncryption/crypto.server";
import { environmentEncryption } from "~/services/environmentEncryption/instance.server";
import { logger } from "~/services/logger.server";
import { generateFriendlyId } from "../friendlyIdentifiers";
import { createRemoteImageBuild, remoteBuildsEnabled } from "../remoteImageBuilder.server";
import { BaseService, ServiceValidationError } from "./baseService.server";
import {
  checkDeployAccess,
  DeploymentAccessError,
  deniedMessage,
} from "../deploymentAccess.server";
import { cardVerificationDeployRefusal } from "../cardVerificationDeployGate.server";
import { TimeoutDeploymentService } from "./timeoutDeployment.server";
import { announceDeploymentFailure } from "./failDeployment.server";
import { checkCliVersion, UNSUPPORTED_CLI_VERSION_ERROR } from "../cliVersionPolicy.server";
import { deployCliVersionPolicy } from "../cliVersionPolicyInstance.server";
import { resolveDeployBaseImages } from "../deployBaseImages.server";
import { getDeploymentImageRef } from "../getDeploymentImageRef.server";
import { tryCatch } from "@trigger.dev/core";
import { getRegistryConfig } from "../registryConfig.server";
import { DeploymentService } from "./deployment.server";
import { recordDeploymentInitialized } from "./recordDeploymentFinished.server";
import { buildEnvVarsEnvelope } from "./initializeDeployment/buildEnvVarsEnvelope.server";
import { withoutBuildArgsUnavailableInBuilds } from "./initializeDeployment/withoutBuildArgsUnavailableInBuilds.server";
import { createDeploymentWithNextVersion } from "./initializeDeployment/createDeploymentWithNextVersion.server";
import {
  cancelSupersededDeployments,
  type SupersededDeployment,
} from "./initializeDeployment/cancelSupersededDeployments.server";
import {
  resolveExternalIdReuse,
  type ExternalIdReuseDeployment,
} from "./initializeDeployment/resolveExternalIdReuse.server";
import { type DeploymentInitiatedByCredential, type WorkerDeployment } from "@trigger.dev/database";
import type { DeploymentAccessController } from "@trigger.dev/plugins";
import { type PrismaClientOrTransaction } from "~/db.server";
import { errAsync } from "neverthrow";

const nanoid = customAlphabet("1234567890abcdefghijklmnopqrstuvwxyz", 8);

type DeploymentEventStream = {
  s2: {
    basin: string;
    stream: string;
    accessToken: string;
  };
};

export type InitializeDeploymentResult =
  | {
      outcome: "created";
      deployment: WorkerDeployment;
      imageRef: string;
      eventStream?: DeploymentEventStream;
      canceledDeployments?: SupersededDeployment[];
    }
  | {
      outcome: "existing";
      deployment: ExternalIdReuseDeployment;
      imageRef: string;
      isPromoted: boolean;
    };

export class InitializeDeploymentService extends BaseService {
  private readonly _deploymentAccess: DeploymentAccessController | null | undefined;
  private readonly _cardRefusal: typeof cardVerificationDeployRefusal;
  private readonly _cliVersionPolicy: typeof deployCliVersionPolicy;

  constructor(
    prisma?: PrismaClientOrTransaction,
    replica?: PrismaClientOrTransaction,
    // Tests inject these; production loads the access plugin and asks billing about the card.
    deploymentAccess?: DeploymentAccessController | null,
    cardRefusal: typeof cardVerificationDeployRefusal = cardVerificationDeployRefusal,
    cliVersionPolicy: typeof deployCliVersionPolicy = deployCliVersionPolicy
  ) {
    super(prisma, replica);
    this._deploymentAccess = deploymentAccess;
    this._cardRefusal = cardRefusal;
    this._cliVersionPolicy = cliVersionPolicy;
  }

  public async call(
    environment: AuthenticatedEnvironment,
    payload: InitializeDeploymentRequestBody,
    options: {
      initiatedByCredential: DeploymentInitiatedByCredential | null;
      cliVersion?: string;
      redeployOf?: string;
      buildEnvVars?: StoredEnvironmentValue;
      buildEnvVarsSourceId?: string;
      trustedDeploy?: BuildServerMetadata["trustedDeploy"];
    }
  ): Promise<InitializeDeploymentResult> {
    return this.traceWithEnv("call", environment, async (span) => {
      // An older CLI attaching to a deployment the build server already created (the commitSha
      // workaround below) isn't a new deploy, so it only gets the read-only check.
      const attachingToExistingDeployment =
        payload.gitMeta?.commitSha?.startsWith("deployment_") === true;
      const access = await checkDeployAccess(
        {
          stage: attachingToExistingDeployment ? "preflight" : "initialize",
          organizationId: environment.organization.id,
          projectId: environment.project.id,
          environmentId: environment.id,
          contentHash: payload.contentHash,
          hasGitMetadata: Boolean(payload.gitMeta?.commitSha || payload.gitMeta?.remoteUrl),
          triggeredVia: payload.triggeredVia,
          cliVersion: options.cliVersion,
        },
        {
          controller: this._deploymentAccess,
          client: this._prisma,
          // The computeOnly writer compares with the stored value it may update.
          // oxlint-disable-next-line trigger-flags/no-raw-org-flags -- computeOnly writer input.
          organizationFeatureFlags: environment.organization.featureFlags,
        }
      );
      if (!access.allowed && access.kind === "denied") {
        throw new DeploymentAccessError(deniedMessage(access));
      }
      // A limit is applied further down, after the idempotent external-id short-circuit, so a
      // re-run that creates nothing is never refused.

      let runtime: BuildRuntime;
      try {
        runtime = resolveBuildRuntime(payload.runtime);
      } catch (error) {
        throw new ServiceValidationError(
          error instanceof Error ? error.message : String(error),
          400
        );
      }

      if (payload.externalId) {
        span.setAttribute("externalId", payload.externalId);
      }
      span.setAttribute("force", payload.force ?? false);

      if (payload.gitMeta?.commitSha?.startsWith("deployment_")) {
        // When we introduced automatic deployments via the build server, we slightly changed the deployment flow
        // mainly in the initialization and starting step: now deployments are first initialized in the `PENDING` status
        // and updated to `BUILDING` once the build server dequeues the build job.
        // Newer versions of the `deploy` command in the CLI will automatically attach to the existing deployment
        // and continue with the build process. For older versions, we can't change the command's client-side behavior,
        // so we need to handle this case here in the initialization endpoint. As we control the env variables which
        // the git meta is extracted from in the build server, we can use those to pass the existing deployment ID
        // to this endpoint. This doesn't affect the git meta on the deployment as it is set prior to this step using the
        // /start endpoint. It's a rather hacky solution, but it will do for now as it enables us to avoid degrading the
        // build server experience for users with older CLI versions. We'll eventually be able to remove this workaround
        // once we stop supporting 3.x CLI versions.

        if (payload.externalId || payload.force) {
          throw new ServiceValidationError(
            "externalId and force are not supported when attaching to an existing deployment",
            400
          );
        }

        const existingDeploymentId = payload.gitMeta.commitSha;
        const existingDeployment = await this._prisma.workerDeployment.findFirst({
          where: {
            environmentId: environment.id,
            friendlyId: existingDeploymentId,
          },
        });

        if (!existingDeployment) {
          throw new ServiceValidationError(
            "Existing deployment not found during deployment initialization"
          );
        }

        span.setAttribute("outcome", "created");

        return {
          outcome: "created",
          deployment: existingDeployment,
          imageRef: existingDeployment.imageReference ?? "",
        };
      }

      // v4 CLI versions always send `payload.type` ("MANAGED" or "V1"). v3 CLI
      // versions never do, so the absence of `type` is a reliable signal that
      // the request came from a 3.x CLI. Detection always runs (so we can
      // observe how many deploys are still using v3), enforcement is gated
      // behind DEPRECATE_V3_CLI_DEPLOYS_ENABLED so it can be rolled out safely.
      if (!payload.type) {
        const enforced = env.DEPRECATE_V3_CLI_DEPLOYS_ENABLED === "1";

        logger.warn("Detected deploy from deprecated v3 CLI", {
          environmentId: environment.id,
          projectId: environment.projectId,
          organizationId: environment.project.organizationId,
          enforced,
        });

        if (enforced) {
          throw new ServiceValidationError(
            "The trigger.dev CLI v3 is no longer supported for deployments. Please upgrade your project to v4: https://trigger.dev/docs/migrating-from-v3"
          );
        }
      }

      if (payload.type === "UNMANAGED") {
        throw new ServiceValidationError("UNMANAGED deployments are not supported");
      }

      const requiredBaseImages = resolveDeployBaseImages(runtime, {
        base: env.DEPLOY_BASE_IMAGES,
        buildBase: env.DEPLOY_BUILD_BASE_IMAGES,
      });

      if (requiredBaseImages && payload.isNativeBuild) {
        throw new ServiceValidationError(
          "This instance requires custom deploy base images, which native builds cannot apply. Deploy without --native-build or --local-bundle.",
          400
        );
      }

      if (requiredBaseImages && payload.supportsInstanceBaseImages !== true) {
        throw new ServiceValidationError(
          "This instance requires custom deploy base images, which this version of the CLI cannot apply. Upgrade the trigger.dev CLI and deploy again.",
          400
        );
      }

      // Upgrade the project to engine "V2" if it's not already. This should cover cases where people deploy to V2 without running dev first.
      if (payload.type === "MANAGED" && environment.project.engine === "V1") {
        await this._prisma.project.update({
          where: {
            id: environment.project.id,
          },
          data: {
            engine: "V2",
          },
        });
      }

      if (payload.selfHosted && remoteBuildsEnabled()) {
        throw new ServiceValidationError(
          "Self-hosted deployments are not supported on this instance"
        );
      }

      const deploymentService = new DeploymentService();

      const reuse = await resolveExternalIdReuse({
        prisma: this._prisma,
        environmentId: environment.id,
        externalId: payload.externalId,
        force: payload.force,
      });

      if (reuse.action === "reject") {
        span.setAttribute("outcome", "rejected");

        throw new ServiceValidationError(
          `A deployment for external id "${payload.externalId}" is already in progress (version ${reuse.deployment.version}). Wait for it to finish, or deploy again with --force to cancel it and start a new one.`,
          409
        );
      }

      if (reuse.action === "short-circuit") {
        span.setAttribute("outcome", "existing");

        logger.debug("Reusing deployed external id, skipping build", {
          environmentId: environment.id,
          projectId: environment.projectId,
          externalId: payload.externalId,
          version: reuse.deployment.version,
        });

        return {
          outcome: "existing",
          deployment: reuse.deployment,
          imageRef: reuse.deployment.imageReference ?? "",
          isPromoted: reuse.isPromoted,
        };
      }

      if (!access.allowed) throw new DeploymentAccessError(deniedMessage(access));

      const cardRefusal = await this._cardRefusal(environment.organization);
      if (cardRefusal) throw new DeploymentAccessError(cardRefusal);

      const { rejection: cliVersionRejection } = checkCliVersion({
        policy: this._cliVersionPolicy(environment.organization),
        version: options.cliVersion,
        createdAt: new Date(),
        rootless: environment.apiKey === null,
        stage: "initialize",
      });

      span.setAttribute("outcome", cliVersionRejection ? "cli_version_rejected" : "created");

      const deploymentId = cuid();
      const encryption = environmentEncryption(this._prisma);
      const prepared =
        payload.isNativeBuild && payload.fromBundle
          ? await encryption.prepareWrite({
              projectId: environment.projectId,
              environmentId: environment.id,
            })
          : undefined;
      const context = {
        environmentId: environment.id,
        purpose: "build-env-vars" as const,
        objectId: deploymentId,
      };
      let droppedFromCopy: string[] = [];
      const encryptedBuildEnvVars = await buildEnvVarsEnvelope(payload, {
        copyFrom: options.buildEnvVars,
        encrypt: (plaintext) => {
          if (!prepared) throw new Error("Missing prepared build encryption key");
          return encryption.encrypt(prepared, context, plaintext);
        },
        decryptSource: async (value) => {
          if (!options.buildEnvVarsSourceId) throw new Error("Missing source deployment identity");
          const source = (
            await encryption.decryptMany([
              {
                projectId: environment.projectId,
                value,
                context: { ...context, objectId: options.buildEnvVarsSourceId },
              },
            ])
          )[0]!;
          const copy = await withoutBuildArgsUnavailableInBuilds(this._prisma, environment, source);
          droppedFromCopy = copy.dropped;
          return copy.plaintext;
        },
        maxKeys: env.DEPLOYMENT_BUILD_ENV_VARS_MAX_KEYS,
        maxBytes: env.DEPLOYMENT_BUILD_ENV_VARS_SIZE_LIMIT_BYTES,
      });

      const canceledDeployments =
        reuse.action === "cancel-then-build" && !cliVersionRejection
          ? await cancelSupersededDeployments({
              deploymentService,
              environmentId: environment.id,
              externalId: reuse.externalId,
              deployments: reuse.deployments,
            })
          : [];

      span.setAttribute("canceledDeploymentCount", canceledDeployments.length);

      // For the `PENDING` initial status, defer the creation of the Depot build until the deployment is started to avoid token expiration issues.
      // For local and native builds we don't need to generate the Depot tokens. We still need to create an empty object sadly due to a bug in older CLI versions.
      const generateExternalBuildToken =
        payload.initialStatus === "PENDING" || payload.isNativeBuild || payload.isLocalBuild;

      const externalBuildData =
        generateExternalBuildToken || cliVersionRejection
          ? ({
              projectId: "-",
              buildToken: "-",
              buildId: "-",
            } satisfies ExternalBuildData)
          : await createRemoteImageBuild(environment.project);

      const triggeredBy = payload.userId
        ? await this._prisma.user.findFirst({
            where: {
              id: payload.userId,
              orgMemberships: {
                some: {
                  organizationId: environment.project.organizationId,
                },
              },
            },
          })
        : undefined;

      const isV4Deployment = payload.type === "MANAGED";
      const registryConfig = getRegistryConfig(isV4Deployment);

      const deploymentShortCode = nanoid(8);

      // We keep using `BUILDING` as the initial status if not explicitly set
      // to avoid changing the behavior for deployments not created in the build server.
      // Native builds always start in the `PENDING` status.
      const initialStatus =
        payload.initialStatus ?? (payload.isNativeBuild ? "PENDING" : "BUILDING");

      const s2StreamOrFail = await deploymentService
        .createEventStream(environment.project, { shortCode: deploymentShortCode })
        .andThen(({ basin, stream }) =>
          deploymentService
            .getEventStreamAccessToken(
              environment.project,
              options.trustedDeploy ? { shortCode: deploymentShortCode } : undefined
            )
            .map((accessToken) => ({
              basin,
              stream,
              accessToken,
            }))
        );

      if (s2StreamOrFail.isErr()) {
        logger.error(
          "Failed to create S2 event stream on deployment initialization, continuing without logs stream",
          {
            environmentId: environment.id,
            projectId: environment.projectId,
            error: s2StreamOrFail.error,
          }
        );
      }

      const eventStream = s2StreamOrFail.isOk()
        ? {
            s2: {
              basin: s2StreamOrFail.value.basin,
              stream: s2StreamOrFail.value.stream,
              accessToken: s2StreamOrFail.value.accessToken,
            },
          }
        : undefined;

      const buildServerMetadata: BuildServerMetadata | undefined =
        payload.isNativeBuild || payload.buildId || options.redeployOf
          ? {
              buildId: payload.buildId,
              trustedDeploy: options.trustedDeploy,
              ...(options.redeployOf ? { redeployOf: options.redeployOf } : {}),
              ...(droppedFromCopy.length ? { droppedBuildArgs: droppedFromCopy } : {}),
              ...(payload.isNativeBuild
                ? {
                    isNativeBuild: payload.isNativeBuild,
                    artifactKey: payload.artifactKey,
                    skipPromotion: payload.skipPromotion,
                    configFilePath: payload.configFilePath,
                    skipEnqueue: payload.skipEnqueue,
                    fromBundle: payload.fromBundle,
                  }
                : {}),
            }
          : undefined;

      // Concurrent deploys to the same environment race on the
      // `(environmentId, version)` unique constraint. The helper retries on
      // P2002, recomputing the version (and re-running the image ref call so
      // the persisted imageReference always matches the persisted version)
      // each attempt.
      const deployment = await createDeploymentWithNextVersion(
        this._prisma,
        environment.id,
        async (nextVersion) => {
          const [imageRefError, imageRefResult] = await tryCatch(
            getDeploymentImageRef({
              registry: registryConfig,
              projectRef: environment.project.externalRef,
              nextVersion,
              environmentType: environment.type,
              deploymentShortCode,
            })
          );

          if (imageRefError) {
            logger.error("Failed to get deployment image ref", {
              environmentId: environment.id,
              projectId: environment.projectId,
              version: nextVersion,
              triggeredById: triggeredBy?.id,
              type: payload.type,
              cause: imageRefError.message,
            });
            throw new ServiceValidationError("Failed to get deployment image ref");
          }

          const { imageRef, isEcr, repoCreated } = imageRefResult;

          logger.debug("Creating deployment", {
            environmentId: environment.id,
            projectId: environment.projectId,
            version: nextVersion,
            triggeredById: triggeredBy?.id,
            type: payload.type,
            imageRef,
            isEcr,
            repoCreated,
            initialStatus,
            artifactKey: payload.isNativeBuild ? payload.artifactKey : undefined,
            isNativeBuild: payload.isNativeBuild,
          });

          return {
            id: deploymentId,
            // Regenerated per attempt: each attempt is a fresh `create` that
            // must satisfy `WorkerDeployment.friendlyId @unique`, so reusing a
            // friendlyId across retries would risk a spurious P2002 on
            // friendlyId instead of the version collision we're retrying.
            friendlyId: generateFriendlyId("deployment"),
            contentHash: payload.contentHash,
            shortCode: deploymentShortCode,
            status: cliVersionRejection ? "FAILED" : initialStatus,
            projectId: environment.projectId,
            externalBuildData,
            buildServerMetadata,
            buildEnvVars: encryptedBuildEnvVars,
            triggeredById: triggeredBy?.id,
            type: payload.type,
            imageReference: imageRef,
            imagePlatform: env.DEPLOY_IMAGE_PLATFORM,
            git: payload.gitMeta ?? undefined,
            commitSHA: payload.gitMeta?.commitSha ?? undefined,
            externalId: payload.externalId,
            runtime,
            cliVersion: options.cliVersion,
            triggeredVia: payload.triggeredVia ?? undefined,
            initiatedByCredential: options.initiatedByCredential,
            ...(cliVersionRejection
              ? {
                  failedAt: new Date(),
                  errorData: { name: UNSUPPORTED_CLI_VERSION_ERROR, message: cliVersionRejection },
                }
              : { startedAt: initialStatus === "BUILDING" ? new Date() : undefined }),
          };
        },
        {
          archiveGuard: {
            type: environment.type,
          },
          beforeCreate: prepared?.keyId
            ? (tx) => encryption.assertWrite(tx, [prepared])
            : undefined,
        }
      );

      recordDeploymentInitialized({
        deployment,
        environment: {
          organizationId: environment.organizationId,
          organizationSlug: environment.organization.slug,
          projectId: environment.projectId,
          projectName: environment.project.name,
          projectRef: environment.project.externalRef,
          environmentId: environment.id,
          environmentType: environment.type,
        },
      });

      if (cliVersionRejection) {
        await announceDeploymentFailure(environment, deployment, cliVersionRejection);
        throw new ServiceValidationError(cliVersionRejection, 400);
      }

      const timeoutMs =
        deployment.status === "PENDING" ? env.DEPLOY_QUEUE_TIMEOUT_MS : env.DEPLOY_TIMEOUT_MS;

      await TimeoutDeploymentService.enqueue(
        deployment.id,
        deployment.status,
        "Building timed out",
        new Date(Date.now() + timeoutMs)
      );

      // For github integration there is no artifactKey, hence we skip it here
      if (payload.isNativeBuild && payload.artifactKey && !payload.skipEnqueue) {
        const result = await deploymentService
          .enqueueBuild(environment, deployment, payload.artifactKey, {
            skipPromotion: payload.skipPromotion,
            configFilePath: payload.configFilePath,
            fromBundle: payload.fromBundle,
          })
          .orElse((error) => {
            logger.error("Failed to enqueue build", {
              environmentId: environment.id,
              projectId: environment.projectId,
              deploymentId: deployment.id,
              error: error.cause,
            });

            return deploymentService
              .cancelDeployment({ id: environment.id }, deployment.friendlyId, {
                canceledReason: "Failed to enqueue build, please try again shortly.",
              })
              .orTee((cancelError) =>
                logger.error("Failed to cancel deployment after failed build enqueue", {
                  environmentId: environment.id,
                  projectId: environment.projectId,
                  deploymentId: deployment.id,
                  error: cancelError,
                })
              )
              .andThen(() => errAsync(error))
              .orElse(() => errAsync(error));
          });

        if (result.isErr()) {
          throw Error("Failed to enqueue build");
        }
      }

      return {
        outcome: "created",
        deployment,
        imageRef: deployment.imageReference ?? "",
        eventStream,
        canceledDeployments,
      };
    });
  }
}
