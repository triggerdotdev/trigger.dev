import {
  isPrismaKnownError,
  type Prisma,
  type PrismaClient,
  type PrismaClientOrTransaction,
} from "@trigger.dev/database";
import cuid from "cuid";
import slug from "slug";
import { $transaction, prisma } from "~/db.server";
import { createApiKeyForEnv, createPkApiKeyForEnv } from "~/models/api-key.server";
import { isValidGitBranchName, sanitizeBranchName } from "@trigger.dev/core/v3/utils/gitBranch";
import {
  type BranchableEnvironmentType,
  isBranchableEnvironment,
  rootEnvironmentWhere,
  toBranchableEnvironmentType,
} from "~/utils/branchableEnvironment";
import { lockRootForProvisioning } from "~/v3/services/worker/rootKeyInjectionPolicy.server";
import { devPresence } from "~/presenters/v3/DevPresence.server";
import { ArchiveBranchService } from "./archiveBranch.server";
import {
  isCredentialFingerprintingEnabled,
  saveRootApiKeyFingerprint,
  userActor,
} from "./credentialFingerprints.server";
import { getRequestActor } from "./auditLogs/auditContext.server";
import { logger } from "./logger.server";
import { getCurrentPlan, getLimit } from "./platform.v3.server";
import { type z } from "zod";
import invariant from "tiny-invariant";
import { type CreateBranchOptions } from "~/utils/branches";
import type {
  PinnedPlacement,
  RunQueuePlacementService,
} from "~/v3/runQueuePartitioning/placement";
import { runQueuePlacement as defaultRunQueuePlacement } from "~/v3/runQueuePartitioning/placement.server";
import {
  applyBillingLimitPauseAfterEnvCreate,
  getInitialEnvPauseStateForBillingLimit,
} from "~/v3/services/billingLimit/getInitialEnvPauseStateForBillingLimit.server";

type CreateBranchOptions = z.infer<typeof CreateBranchOptions>;
type OrgFilter =
  | { type: "userMembership"; userId: string }
  | { type: "orgId"; organizationId: string };

const DEV_BRANCH_STALE_AFTER_MS = 60 * 60 * 1000;
const DEV_BRANCH_AUTO_ARCHIVE_LIMIT = 3;

/** The branch limit used when the plan sets none: no limit in practice. */
export const NO_BRANCH_LIMIT = 100_000_000;

/** The unique key a branch upsert matches: shortcode for preview, slug and member for dev. */
export function branchKey(
  parent: { type: string; orgMemberId: string | null },
  projectId: string,
  branchSlug: string
) {
  return parent.type === "DEVELOPMENT"
    ? { projectId, slug: branchSlug, orgMemberId: parent.orgMemberId }
    : { projectId, shortcode: branchSlug };
}

/** The slug a branch environment gets; different names can share one. */
export const branchSlugFor = (parentSlug: string, branchName: string) =>
  slug(`${parentSlug}-${branchName}`);

const branchConflict = (branchName: string) => ({
  success: false as const,
  conflict: true as const,
  limits: undefined,
  error: `A branch named "${branchName}" already exists`,
});

export class UpsertBranchService {
  #prismaClient: PrismaClient;
  #runQueuePlacement: RunQueuePlacementService;

  constructor(
    prismaClient: PrismaClient = prisma,
    runQueuePlacement: RunQueuePlacementService = defaultRunQueuePlacement
  ) {
    this.#prismaClient = prismaClient;
    this.#runQueuePlacement = runQueuePlacement;
  }

  public async call(
    // The orgFilter approach is not ideal but we need to keep it this way for now because of how the service is used in routes and api endpoints.
    // Currently authorization checks are spread across the controller/route layer and the service layer. Often we check in multiple places for org/project membership.
    // Ideally we would take care of both the authentication and authorization checks in the controllers and routes.
    // That would unify how we handle authorization and org/project membership checks. Also it would make the service layer queries simpler.
    orgFilter: OrgFilter,
    { projectId, env, branchName, git }: CreateBranchOptions,
    {
      archiveToMakeRoom = true,
      createOnly = false,
    }: { archiveToMakeRoom?: boolean; createOnly?: boolean } = {}
  ) {
    const parentEnvType = toBranchableEnvironmentType(env);
    // Dev branch creation is always user-scoped (org tokens are rejected upstream),
    // so we can disambiguate the per-member dev root by userId.
    const userId = orgFilter.type === "userMembership" ? orgFilter.userId : undefined;

    const sanitizedBranchName = sanitizeBranchName(branchName);
    if (!sanitizedBranchName) {
      return {
        success: false as const,
        error: "Branch name has an invalid format",
      };
    }

    if (!isValidGitBranchName(sanitizedBranchName)) {
      return {
        success: false as const,
        error: "Invalid branch name, contains disallowed character sequences",
      };
    }

    try {
      const parentEnvironment = await this.#prismaClient.runtimeEnvironment.findFirst({
        where: {
          projectId,
          // Locate the branchable parent structurally (root env of this type),
          // not by its magic slug. Branchability is asserted below.
          ...rootEnvironmentWhere(parentEnvType, { userId }),
          organization:
            orgFilter.type === "userMembership"
              ? {
                  members: {
                    some: {
                      userId: orgFilter.userId,
                    },
                  },
                }
              : { id: orgFilter.organizationId },
        },
        include: {
          organization: {
            select: {
              id: true,
              slug: true,
              maximumConcurrencyLimit: true,
              // Read for run-queue placement only; not returned to callers.
              featureFlags: true,
            },
          },
          project: {
            select: {
              id: true,
              slug: true,
            },
          },
        },
      });

      // Dev environments are scoped per org member, so a dev branch must inherit
      // its parent's orgMemberId. Preview parents have no orgMember (orgMemberId is null).
      if (!parentEnvironment) {
        // This should never happen
        if (env === "development") {
          return {
            success: false as const,
            error: "Error: No default dev runtime environment setup.",
          };
        }
        return {
          success: false as const,
          error: "You don't have preview branches setup. Go to the dashboard to enable them.",
        };
      }

      if (!isBranchableEnvironment(parentEnvironment)) {
        return {
          success: false as const,
          error: `Your ${env} environment is not branchable`,
        };
      }

      if (createOnly) {
        const taken = await this.#prismaClient.runtimeEnvironment.findFirst({
          where: {
            ...branchKey(
              parentEnvironment,
              parentEnvironment.project.id,
              branchSlugFor(parentEnvironment.slug, sanitizedBranchName)
            ),
            archivedAt: null,
          },
          select: { id: true },
        });
        if (taken) return branchConflict(sanitizedBranchName);
      }

      // oxlint-disable-next-line trigger-flags/no-raw-org-flags -- only feeds run-queue placement, whose pins are globally locked, never a rule value.
      const { featureFlags: orgFeatureFlags, ...organization } = parentEnvironment.organization;

      let limits = await checkBranchLimit({
        prisma: this.#prismaClient,
        organizationId: parentEnvironment.organization.id,
        projectId: parentEnvironment.project.id,
        type: parentEnvType,
        userId,
        newBranchName: sanitizedBranchName,
      });
      const autoArchivedBranches =
        limits.isAtLimit && archiveToMakeRoom && !createOnly
          ? await autoArchiveStaleDevBranches({
              prisma: this.#prismaClient,
              orgFilter,
              parentEnvironment,
              userId,
              limit: limits.limit,
            })
          : [];

      if (autoArchivedBranches.length > 0) {
        limits = await checkBranchLimit({
          prisma: this.#prismaClient,
          organizationId: parentEnvironment.organization.id,
          projectId: parentEnvironment.project.id,
          type: parentEnvType,
          userId,
          newBranchName: sanitizedBranchName,
        });
      }

      if (limits.isAtLimit) {
        // DEVELOPMENT has no upgrade path, so only PREVIEW mentions upgrading.
        const remediation =
          parentEnvType === "PREVIEW"
            ? "Use the CLI to view your existing branches and archive any you no longer need, or upgrade to get more."
            : "Use the CLI to view your existing branches and archive any you no longer need.";

        return {
          success: false as const,
          error: `You've used all ${limits.used} of ${limits.limit} branches for your plan. ${remediation}`,
          limits,
        };
      }

      const branchSlug = branchSlugFor(parentEnvironment.slug, sanitizedBranchName);
      const apiKey =
        parentEnvironment.apiKey === null ? null : createApiKeyForEnv(parentEnvironment.type);
      const pkApiKey = createPkApiKeyForEnv(parentEnvironment.type);
      const isDevelopmentBranch = parentEnvironment.type === "DEVELOPMENT";
      // Dev branches can share a slug across members, so their identity is scoped by
      // orgMemberId. Shortcodes remain project-scoped and use the parent's unique
      // shortcode to distinguish otherwise identical branch slugs.
      const shortcode = isDevelopmentBranch
        ? `${branchSlug}-${parentEnvironment.shortcode}`
        : branchSlug;
      const key = branchKey(parentEnvironment, parentEnvironment.project.id, branchSlug);
      let branchWhere: Prisma.RuntimeEnvironmentWhereUniqueInput;
      if ("slug" in key) {
        invariant(key.orgMemberId, "Development branches require an org member");
        branchWhere = { projectId_slug_orgMemberId: { ...key, orgMemberId: key.orgMemberId } };
      } else {
        branchWhere = { projectId_shortcode: key };
      }
      const billingPause = await getInitialEnvPauseStateForBillingLimit(
        parentEnvironment.organization.id,
        parentEnvironment.type
      );

      // Only a branch this call creates gets the new key, so only then does it need a fingerprint.
      // The id is chosen here so the fingerprint can name the branch.
      const branchId = cuid();
      const fingerprinting = apiKey !== null && (await isCredentialFingerprintingEnabled());
      const placing = await this.#runQueuePlacement.isEnabledWhenReady();
      // Fingerprinting and placement both act only on a branch this call creates. Read once, and
      // only when one of them is on.
      let branchExists =
        (fingerprinting || placing) &&
        (await this.#prismaClient.runtimeEnvironment.findUnique({
          where: branchWhere,
          select: { id: true },
        })) !== null;

      if (createOnly && branchExists) return branchConflict(sanitizedBranchName);

      // A branch found above is only updated. The upsert below would create a
      // new, unplaced row if an archive renamed this branch since the check; if it's gone, it is
      // created like any new branch, fences first.
      const updateExistingBranch = () =>
        this.#prismaClient.runtimeEnvironment
          .update({
            where: branchWhere,
            data: { git: git ?? undefined },
            include: { organization: true, project: true },
          })
          .catch((error: unknown) => {
            if (isPrismaKnownError(error) && error.code === "P2025") return null;
            throw error;
          });
      let existingBranch: Awaited<ReturnType<typeof updateExistingBranch>> = null;
      if (branchExists) {
        existingBranch = await updateExistingBranch();
        if (!existingBranch) branchExists = false;
      }

      if (apiKey && fingerprinting && !branchExists) {
        await saveRootApiKeyFingerprint(
          apiKey,
          {
            id: branchId,
            organizationId: parentEnvironment.organization.id,
            projectId: parentEnvironment.project.id,
          },
          // Without a user (an organization access token or API key), whoever authenticated the
          // request created it.
          userId ? userActor(userId) : getRequestActor()
        );
      }

      // A branch is reached with its parent's key as soon as its row commits, so a branch pinned to
      // another run-queue partition gets its fences before the row exists. With no pin this writes
      // nothing and the upsert below runs as before; with placement switched off it reads nothing.
      // A branch that already exists (every redeploy of it) is placed already: nothing to write.
      let placement: PinnedPlacement | undefined;
      if (placing && !branchExists) {
        try {
          placement = await this.#runQueuePlacement.writeFencesBeforeCreate({
            environmentId: branchId,
            organizationId: parentEnvironment.organization.id,
            parentEnvironmentId: parentEnvironment.id,
            orgFeatureFlags: orgFeatureFlags,
          });
        } catch (error) {
          // The detail names internal partitions; the caller only needs to know it can retry.
          logger.error("UpsertBranchService: run-queue fence write failed", {
            branchId,
            organizationId: parentEnvironment.organization.id,
            error,
          });
          return {
            success: false as const,
            error: "Failed to create the branch. Please try again.",
          };
        }
      }

      const now = new Date();
      const createData: Prisma.RuntimeEnvironmentCreateInput = {
        id: branchId,
        slug: branchSlug,
        apiKey,
        pkApiKey,
        rootApiKeyHiddenAt: apiKey ? now : null,
        shortcode,
        maximumConcurrencyLimit: parentEnvironment.maximumConcurrencyLimit,
        paused: billingPause.paused,
        pauseSource: billingPause.pauseSource,
        organization: {
          connect: {
            id: parentEnvironment.organization.id,
          },
        },
        project: {
          connect: { id: parentEnvironment.project.id },
        },
        branchName: sanitizedBranchName,
        type: parentEnvironment.type,
        parentEnvironment: {
          connect: { id: parentEnvironment.id },
        },
        orgMember: parentEnvironment.orgMemberId
          ? { connect: { id: parentEnvironment.orgMemberId } }
          : undefined,
        git: git ?? undefined,
      };
      const upsertBranch = (client: PrismaClientOrTransaction) =>
        createOnly
          ? client.runtimeEnvironment.create({
              data: createData,
              include: { organization: true, project: true },
            })
          : client.runtimeEnvironment.upsert({
              where: branchWhere,
              create: createData,
              update: {
                git: git ?? undefined,
              },
              include: {
                organization: true,
                project: true,
              },
            });
      // The create connects relations, so Prisma runs this upsert as a read then an insert: a
      // concurrent request creating the same branch can land in between, and this insert then
      // fails on the branch's unique key. The second attempt finds the row that request created.
      // A pinned branch's placement row commits with the branch row, and only when this call
      // created it.
      const createBranch = async () => {
        if (!placement && !apiKey) return upsertBranch(this.#prismaClient);
        const created = await $transaction(this.#prismaClient, "upsertBranch", async (tx) => {
          if (apiKey) await lockRootForProvisioning(tx, parentEnvironment.id);
          const row = await upsertBranch(tx);
          if (placement && row.id === branchId)
            await this.#runQueuePlacement.recordPlacement(tx, placement);
          return row;
        });
        if (!created) throw new Error("Branch upsert transaction returned no row");
        return created;
      };
      let branch: Awaited<ReturnType<typeof createBranch>>;
      if (existingBranch) {
        branch = existingBranch;
      } else if (createOnly) {
        try {
          branch = await createBranch();
        } catch (error) {
          if (isPrismaKnownError(error) && error.code === "P2002") {
            return branchConflict(sanitizedBranchName);
          }
          throw error;
        }
      } else {
        branch = await createBranch().catch((error: unknown) => {
          if (!isPrismaKnownError(error) || error.code !== "P2002") throw error;
          return createBranch();
        });
      }

      // Only this call's create uses branchId, so any other id is a row someone else made.
      const alreadyExisted = branch.id !== branchId;
      await applyBillingLimitPauseAfterEnvCreate(branch);

      return {
        success: true as const,
        alreadyExisted: alreadyExisted,
        branch,
        organization,
        project: parentEnvironment.project,
        autoArchivedBranches,
      };
    } catch (e) {
      logger.error("CreateBranchService error", { error: e });
      return {
        success: false as const,
        error: e instanceof Error ? e.message : "Failed to create branch",
      };
    }
  }
}

async function autoArchiveStaleDevBranches({
  prisma,
  orgFilter,
  parentEnvironment,
  userId,
  limit,
}: {
  prisma: PrismaClient;
  orgFilter: OrgFilter;
  parentEnvironment: {
    id: string;
    type: string;
    orgMemberId: string | null;
    project: { id: string };
  };
  userId?: string;
  limit: number;
}) {
  if (parentEnvironment.type !== "DEVELOPMENT" || !userId) return [];

  try {
    const branches = await prisma.runtimeEnvironment.findMany({
      where: {
        parentEnvironmentId: parentEnvironment.id,
        archivedAt: null,
      },
      select: { id: true, branchName: true, createdAt: true },
    });
    const recentBranches = await devPresence.getRecentBranchIds(
      userId,
      parentEnvironment.project.id
    );
    const connectedBranches = await devPresence.isConnectedMany(
      branches.map((branch) => branch.id)
    );
    const staleBefore = Date.now() - DEV_BRANCH_STALE_AFTER_MS;
    const candidates = branches
      .filter((branch) => {
        if (connectedBranches.get(branch.id)) return false;
        const lastActivity = recentBranches.get(branch.id)?.getTime() ?? branch.createdAt.getTime();
        return lastActivity <= staleBefore;
      })
      .sort((a, b) => {
        const aActivity = recentBranches.get(a.id)?.getTime() ?? a.createdAt.getTime();
        const bActivity = recentBranches.get(b.id)?.getTime() ?? b.createdAt.getTime();
        return aActivity - bActivity;
      })
      .slice(0, DEV_BRANCH_AUTO_ARCHIVE_LIMIT);

    const used = await prisma.runtimeEnvironment.count({
      where: {
        projectId: parentEnvironment.project.id,
        orgMemberId: parentEnvironment.orgMemberId,
        type: "DEVELOPMENT",
        archivedAt: null,
      },
    });
    if (used < limit) return [];

    const archiveService = new ArchiveBranchService(prisma);
    const results = await Promise.all(
      candidates.map((candidate) => archiveService.call(orgFilter, { environmentId: candidate.id }))
    );

    return results.flatMap((result) =>
      result.success && result.branch.branchName
        ? [{ id: result.branch.id, branchName: result.branch.branchName }]
        : []
    );
  } catch (error) {
    logger.warn("Failed to auto-archive stale development branches", {
      projectId: parentEnvironment.project.id,
      error,
    });
    return [];
  }
}

export async function checkBranchLimit({
  prisma,
  organizationId,
  projectId,
  userId,
  type,
  newBranchName,
}: {
  prisma: PrismaClientOrTransaction;
  organizationId: string;
  projectId: string;
  userId?: string;
  type: BranchableEnvironmentType;
  newBranchName?: string;
}) {
  let orgMemberWhere = {};
  if (type === "DEVELOPMENT") {
    invariant(userId, "Cannot use org access for dev server");
    orgMemberWhere = { orgMember: { userId } };
  }

  const usedEnvs = await prisma.runtimeEnvironment.findMany({
    where: {
      projectId,
      type,
      // For PREVIEW, count only branches (exclude the branchable parent). For
      // DEVELOPMENT, the root env counts toward the limit alongside its branches.
      ...(type === "PREVIEW" ? { parentEnvironmentId: { not: null } } : {}),
      ...orgMemberWhere,
      archivedAt: null,
    },
  });

  const count = newBranchName
    ? usedEnvs.filter((env) => env.branchName !== newBranchName).length
    : usedEnvs.length;

  const limitName = type === "PREVIEW" ? "branches" : "branchesDev";
  const baseLimit = await getLimit(organizationId, limitName, NO_BRANCH_LIMIT);
  const currentPlan = await getCurrentPlan(organizationId);
  const purchasedBranches = currentPlan?.v3Subscription?.addOns?.branches?.purchased ?? 0;
  // We deliberately include purchased PREVIEW branches in DEV limits... (not documented anywhere)
  const limit = baseLimit + purchasedBranches;

  return {
    used: count,
    limit,
    isAtLimit: count >= limit,
  };
}
