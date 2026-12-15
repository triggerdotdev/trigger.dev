import {
  boundedIn,
  type Organization,
  type Prisma,
  type PrismaClient,
  type Project,
  type RuntimeEnvironment,
} from "@trigger.dev/database";
import { tryCatch } from "@trigger.dev/core/v3";
import pMap from "p-map";
import { createServerSigningKeys } from "~/services/serverSigningKeys.server";
import { $transaction, type PrismaTransactionClient } from "~/db.server";

const ORG_PROVISIONING_PARALLELISM = 10;

export type ProvisioningEnvironment = RuntimeEnvironment & {
  organization: Organization;
  project: Project;
};

export type PushEnvLimit = (environment: ProvisioningEnvironment, limit: number) => Promise<void>;

const RECONCILE_ROUNDS = 3;

/**
 * Pause and resume write the row before pushing, so re-reading until it matches our last push
 * guarantees the stored state lands last. Throws if it keeps changing, so the job retries.
 */
export function reconcilingPush(prisma: PrismaClient, push: PushEnvLimit): PushEnvLimit {
  return async (environment, limit) => {
    let target = environment;
    let pushed = limit;

    for (let round = 0; round < RECONCILE_ROUNDS; round++) {
      await push(target, pushed);

      const current = await prisma.runtimeEnvironment.findFirst({
        where: { id: environment.id },
        select: { paused: true, maximumConcurrencyLimit: true },
      });
      if (!current) return;

      const stored = current.paused ? 0 : current.maximumConcurrencyLimit;
      if (stored === pushed) return;

      target = { ...target, ...current };
      pushed = stored;
    }

    throw new Error(`Environment ${environment.id} kept changing while its limit was pushed`);
  };
}

export type ConcurrencyLimits = {
  organization?: number;
  development?: number;
  staging?: number;
  production?: number;
  // Keeps each env's concurrency above `previous` defaults, trimmed to `purchased` when it's given.
  allocations?: { previous: { staging: number; production: number }; purchased?: number };
};

type NonDevDefaults = { staging: number; production: number };

type AllocatableEnvironment = {
  id: string;
  type: RuntimeEnvironment["type"];
  maximumConcurrencyLimit: number;
  // Branchable parents, archived envs and deleted projects hold no allocation.
  allocatable: boolean;
};

// Non-production first, so production keeps its share longest.
const TRIM_ORDER: RuntimeEnvironment["type"][] = ["PREVIEW", "STAGING", "PRODUCTION"];

const defaultFor = (type: RuntimeEnvironment["type"], defaults: NonDevDefaults) =>
  type === "PRODUCTION" ? defaults.production : defaults.staging;

/**
 * Each env's new limit: the new plan default plus the concurrency it had allocated above the old one.
 * When the allocations add up to more than was purchased, the excess comes off preview, then staging,
 * then production, each group lowered in proportion to what its envs hold.
 */
function planEnvironmentLimits(
  environments: AllocatableEnvironment[],
  next: NonDevDefaults,
  previous: NonDevDefaults,
  purchased: number | undefined
): Map<string, number> {
  const extra = new Map(
    environments.map((env) => [
      env.id,
      env.allocatable
        ? Math.max(0, env.maximumConcurrencyLimit - defaultFor(env.type, previous))
        : 0,
    ])
  );
  let over = purchased === undefined ? 0 : sum([...extra.values()]) - Math.max(0, purchased);

  for (const type of TRIM_ORDER) {
    if (over <= 0) break;
    const group = environments.filter((env) => env.type === type && extra.get(env.id)! > 0);
    const held = sum(group.map((env) => extra.get(env.id)!));
    const keep = held - Math.min(over, held);
    for (const [id, amount] of shareProportionally(
      group.map((env) => [env.id, extra.get(env.id)!]),
      keep
    )) {
      extra.set(id, amount);
    }
    over -= held - keep;
  }

  return new Map(
    environments.map((env) => [env.id, defaultFor(env.type, next) + extra.get(env.id)!])
  );
}

// Largest remainder, so the shares add up to exactly `total`.
function shareProportionally(weights: [string, number][], total: number): [string, number][] {
  const sumOfWeights = sum(weights.map(([, weight]) => weight));
  if (sumOfWeights === 0) return weights.map(([id]) => [id, 0]);

  const exact = weights.map(([id, weight]) => ({ id, value: (weight * total) / sumOfWeights }));
  const shares = exact.map(({ id, value }) => ({ id, share: Math.floor(value), rest: value % 1 }));
  let left = total - sum(shares.map(({ share }) => share));
  for (const entry of [...shares].sort((a, b) => b.rest - a.rest)) {
    if (left <= 0) break;
    entry.share++;
    left--;
  }
  return shares.map(({ id, share }) => [id, share]);
}

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

// Pushes every env in the target state, not just changed ones, so a retry repairs a crashed run.
export async function convergeOrgRunsEnabled(
  organizationId: string,
  deps: {
    prisma: PrismaClient;
    pushEnvLimit: PushEnvLimit;
  }
): Promise<{ updated: number; pushed: number }> {
  const { prisma, pushEnvLimit } = deps;

  const organization = await prisma.organization.findFirst({ where: { id: organizationId } });
  if (!organization) return { updated: 0, pushed: 0 };

  const enable = organization.runsEnabled;
  const nonDevEnvironments = {
    organizationId,
    type: { not: "DEVELOPMENT" },
    archivedAt: null,
  } satisfies Prisma.RuntimeEnvironmentWhereInput;

  // Billing-limit pauses are left to the billing-limit flow.
  const { count } = await prisma.runtimeEnvironment.updateMany({
    where: {
      ...nonDevEnvironments,
      ...(enable ? { paused: true, pauseSource: null } : { paused: false }),
    },
    data: { paused: !enable },
  });

  const settled = await prisma.runtimeEnvironment.findMany({
    where: { ...nonDevEnvironments, paused: !enable },
    include: { project: true },
  });

  let failed = 0;
  await pMap(
    settled,
    async (env) => {
      const limit = enable ? env.maximumConcurrencyLimit : 0;
      const [error] = await tryCatch(pushEnvLimit({ ...env, organization }, limit));
      if (error) failed++;
    },
    { concurrency: ORG_PROVISIONING_PARALLELISM }
  );

  if (failed > 0) {
    throw new Error(
      `Failed to ${enable ? "resume" : "pause"} ${failed} of ${settled.length} environments`
    );
  }

  return { updated: count, pushed: settled.length };
}

export async function setOrgConcurrencyLimits(
  organizationId: string,
  limits: ConcurrencyLimits,
  prisma: PrismaClient
) {
  const byType = [
    { types: ["DEVELOPMENT"] as const, limit: limits.development },
    { types: ["STAGING", "PREVIEW"] as const, limit: limits.staging },
    { types: ["PRODUCTION"] as const, limit: limits.production },
  ];

  const { allocations, staging, production } = limits;
  // A plan with a 0 default (Free has no staging) resets as before: nothing is bought on it.
  const keepAllocations = allocations && staging && production;

  if (limits.organization !== undefined && !keepAllocations) {
    await prisma.organization.update({
      where: { id: organizationId },
      data: { maximumConcurrencyLimit: limits.organization },
    });
  }

  for (const { types, limit } of byType) {
    if (!limit) continue;
    if (keepAllocations && types[0] !== "DEVELOPMENT") continue;
    await prisma.runtimeEnvironment.updateMany({
      where: { organizationId, type: { in: boundedIn([...types]) }, project: { version: "V3" } },
      data: { maximumConcurrencyLimit: limit },
    });
  }

  if (!keepAllocations) return;
  // Serializable, like a dashboard allocation: a change saved meanwhile makes one of the two fail
  // and retry against the rows as they are, instead of being overwritten.
  await $transaction(
    prisma,
    "setNonDevLimitsKeepingAllocations",
    (tx) =>
      setNonDevLimitsKeepingAllocations(
        organizationId,
        limits.organization,
        { staging, production },
        allocations,
        tx
      ),
    { isolationLevel: "Serializable" }
  );
}

async function setNonDevLimitsKeepingAllocations(
  organizationId: string,
  organizationLimit: number | undefined,
  next: NonDevDefaults,
  { previous, purchased }: NonNullable<ConcurrencyLimits["allocations"]>,
  tx: PrismaTransactionClient
) {
  // The org limit is written in this transaction too, so finding it already at the new value means
  // this transition was applied: a retry rebases from the new defaults, not the old ones again.
  const organization = await tx.organization.findFirst({
    where: { id: organizationId },
    select: { maximumConcurrencyLimit: true },
  });
  const replayed =
    organizationLimit !== undefined && organization?.maximumConcurrencyLimit === organizationLimit;

  const environments = await tx.runtimeEnvironment.findMany({
    where: {
      organizationId,
      type: { in: boundedIn(["STAGING", "PREVIEW", "PRODUCTION"]) },
      project: { version: "V3" },
    },
    select: {
      id: true,
      type: true,
      maximumConcurrencyLimit: true,
      isBranchableEnvironment: true,
      archivedAt: true,
      project: { select: { deletedAt: true } },
    },
  });

  const limits = planEnvironmentLimits(
    environments.map((env) => ({
      id: env.id,
      type: env.type,
      maximumConcurrencyLimit: env.maximumConcurrencyLimit,
      allocatable: !env.isBranchableEnvironment && !env.archivedAt && !env.project.deletedAt,
    })),
    next,
    replayed ? next : previous,
    purchased
  );

  const idsByLimit = new Map<number, string[]>();
  for (const [id, limit] of limits) idsByLimit.set(limit, [...(idsByLimit.get(limit) ?? []), id]);
  for (const [limit, ids] of idsByLimit) {
    await tx.runtimeEnvironment.updateMany({
      where: { id: { in: boundedIn(ids) } },
      data: { maximumConcurrencyLimit: limit },
    });
  }
  if (organizationLimit !== undefined) {
    await tx.organization.update({
      where: { id: organizationId },
      data: { maximumConcurrencyLimit: organizationLimit },
    });
  }
}

export async function pushOrgConcurrencyLimits(
  organizationId: string,
  deps: {
    prisma: PrismaClient;
    pushEnvLimit: PushEnvLimit;
    recalculatePercentLimits: (environment: ProvisioningEnvironment) => Promise<{ failed: number }>;
  }
): Promise<{ pushed: number }> {
  const { prisma, pushEnvLimit, recalculatePercentLimits } = deps;

  const organization = await prisma.organization.findFirst({ where: { id: organizationId } });
  if (!organization) return { pushed: 0 };

  const environments = await prisma.runtimeEnvironment.findMany({
    where: { organizationId, archivedAt: null, project: { version: "V3", deletedAt: null } },
    include: { project: true },
  });

  let failed = 0;
  await pMap(
    environments,
    async (env) => {
      const environment = { ...env, organization };
      const [pushError] = await tryCatch(
        pushEnvLimit(environment, env.paused ? 0 : env.maximumConcurrencyLimit)
      );
      const [recalcError, recalc] = await tryCatch(recalculatePercentLimits(environment));
      if (pushError || recalcError || recalc.failed > 0) failed++;
    },
    { concurrency: ORG_PROVISIONING_PARALLELISM }
  );

  if (failed > 0) {
    throw new Error(
      `Failed to push concurrency for ${failed} of ${environments.length} environments`
    );
  }

  return { pushed: environments.length };
}

export async function provisionOrgStagingEnvironments(
  organizationId: string,
  deps: {
    prisma: PrismaClient;
    createEnvironment: (
      organization: Organization,
      project: Project,
      type: "STAGING" | "PREVIEW"
    ) => Promise<void>;
    pushEnvLimit: PushEnvLimit;
  }
): Promise<{ created: number; projects: number }> {
  const { prisma, createEnvironment, pushEnvLimit } = deps;

  const organization = await prisma.organization.findFirst({
    where: { id: organizationId },
    include: {
      projects: {
        where: { deletedAt: null },
        include: {
          environments: {
            where: { type: { in: ["STAGING", "PREVIEW"] }, parentEnvironmentId: null },
          },
        },
      },
    },
  });
  if (!organization) return { created: 0, projects: 0 };

  const { projects, ...org } = organization;
  const work = projects.flatMap((project) =>
    (["STAGING", "PREVIEW"] as const).map((type) => ({
      project,
      type,
      existing: project.environments.find((env) => env.type === type),
    }))
  );

  let created = 0;
  await pMap(
    work,
    async ({ project, type, existing }) => {
      if (existing) {
        if (existing.apiKey === null && existing.serverSigningSecrets === null) {
          await createServerSigningKeys(existing.id, project.id);
        }
        const limit = existing.paused ? 0 : existing.maximumConcurrencyLimit;
        await pushEnvLimit({ ...existing, organization: org, project }, limit);
        return;
      }
      await createEnvironment(org, project, type);
      created++;
    },
    { concurrency: ORG_PROVISIONING_PARALLELISM }
  );

  return { created, projects: projects.length };
}
