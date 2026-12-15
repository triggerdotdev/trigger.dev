import {
  GITHUB_ACTIONS_ISSUER,
  TrustedDeployRepositorySettings,
  TrustedDeployPolicy,
} from "@trigger.dev/core/v3";
import type { z } from "zod/v4";
import {
  $transaction,
  prisma,
  type PrismaClientOrTransaction,
  type PrismaTransactionClient,
} from "~/db.server";

export async function getTrustedDeploySettings(projectId: string, environmentId: string) {
  const [repository, environment] = await Promise.all([
    prisma.trustedDeployRepository.findFirst({ where: { projectId } }),
    prisma.runtimeEnvironment.findFirst({
      where: {
        id: environmentId,
        projectId,
        parentEnvironmentId: null,
        archivedAt: null,
        type: { in: ["STAGING", "PREVIEW", "PRODUCTION"] },
      },
      select: {
        id: true,
        type: true,
        trustedDeployGrant: {
          select: {
            updatedAt: true,
            enabled: true,
            scope: true,
            scopeValue: true,
            additionalClaims: true,
          },
        },
      },
    }),
  ]);

  return {
    repository,
    environment,
  };
}

export async function saveTrustedDeployRepository(
  projectId: string,
  input: z.infer<typeof TrustedDeployRepositorySettings>,
  db: PrismaClientOrTransaction = prisma
) {
  const settings = TrustedDeployRepositorySettings.parse(input);
  const result = await $transaction(
    db,
    "saveTrustedDeployRepository",
    async (tx) => {
      const { identityChanged } = await upsertTrustedDeployRepository(tx, projectId, settings);
      return { identityChanged };
    },
    { isolationLevel: "Serializable", maxRetries: 3 }
  );
  if (!result) throw new Error("Could not save trusted repository.");
  return result;
}

async function upsertTrustedDeployRepository(
  tx: PrismaTransactionClient,
  projectId: string,
  settings: z.infer<typeof TrustedDeployRepositorySettings>
) {
  const existing = await tx.trustedDeployRepository.findFirst({ where: { projectId } });
  const identityChanged = Boolean(
    existing &&
    (existing.issuer !== GITHUB_ACTIONS_ISSUER ||
      existing.repositoryOwner !== settings.repositoryOwner ||
      existing.repositoryName !== settings.repositoryName ||
      existing.repositoryId !== (settings.repositoryId ?? null) ||
      existing.repositoryOwnerId !== (settings.repositoryOwnerId ?? null))
  );
  const data = {
    ...settings,
    repositoryId: settings.repositoryId ?? null,
    repositoryOwnerId: settings.repositoryOwnerId ?? null,
    issuer: GITHUB_ACTIONS_ISSUER,
  };
  const repository = await tx.trustedDeployRepository.upsert({
    where: { projectId },
    create: { projectId, ...data },
    update: data,
  });
  if (identityChanged) {
    await tx.trustedDeployEnvironment.updateMany({
      where: { trustedDeployRepositoryId: repository.id },
      data: { enabled: false },
    });
  }
  return { repository, identityChanged };
}

async function upsertTrustedDeployGrant(
  tx: PrismaTransactionClient,
  repositoryId: string,
  runtimeEnvironmentId: string,
  policy: z.infer<typeof TrustedDeployPolicy>
) {
  const data = { enabled: true, ...policy };
  await tx.trustedDeployEnvironment.upsert({
    select: { id: true },
    where: { runtimeEnvironmentId },
    create: { runtimeEnvironmentId, trustedDeployRepositoryId: repositoryId, ...data },
    update: data,
  });
}

export type TrustedDeployEnvironmentGrantInput = {
  runtimeEnvironmentId: string;
  type: "STAGING" | "PREVIEW" | "PRODUCTION";
  policy: z.input<typeof TrustedDeployPolicy>;
};

export async function replaceTrustedDeployConfiguration(
  projectId: string,
  input: {
    repository: z.input<typeof TrustedDeployRepositorySettings>;
    grants: TrustedDeployEnvironmentGrantInput[];
  },
  db: PrismaClientOrTransaction = prisma
) {
  const settings = TrustedDeployRepositorySettings.parse(input.repository);
  const grants = input.grants.map((grant) => ({
    ...grant,
    policy: TrustedDeployPolicy.parse(grant.policy),
  }));
  const result = await $transaction(
    db,
    "replaceTrustedDeployConfiguration",
    async (tx) => {
      for (const grant of grants) {
        const environment = await tx.runtimeEnvironment.findFirst({
          where: {
            id: grant.runtimeEnvironmentId,
            projectId,
            type: grant.type,
            parentEnvironmentId: null,
            archivedAt: null,
          },
          select: { id: true },
        });
        if (!environment) {
          throw new TrustedDeploySettingsError("Environment not found.");
        }
      }
      const { repository } = await upsertTrustedDeployRepository(tx, projectId, settings);
      for (const type of ["STAGING", "PREVIEW", "PRODUCTION"] as const) {
        if (grants.some((grant) => grant.type === type)) continue;
        await tx.trustedDeployEnvironment.deleteMany({
          where: { trustedDeployRepositoryId: repository.id, runtimeEnvironment: { type } },
        });
      }
      for (const grant of grants) {
        await upsertTrustedDeployGrant(tx, repository.id, grant.runtimeEnvironmentId, grant.policy);
      }
      return { saved: true };
    },
    { isolationLevel: "Serializable", maxRetries: 3 }
  );
  if (!result) throw new Error("Could not save trusted publishing configuration.");
}

export async function deleteTrustedDeployRepository(
  projectId: string,
  db: PrismaClientOrTransaction = prisma
) {
  await db.trustedDeployRepository.deleteMany({ where: { projectId } });
}

export async function deleteTrustedDeployEnvironment(
  projectId: string,
  runtimeEnvironmentId: string,
  db: PrismaClientOrTransaction = prisma
) {
  await db.trustedDeployEnvironment.deleteMany({
    where: {
      runtimeEnvironmentId,
      runtimeEnvironment: { projectId, parentEnvironmentId: null },
      trustedDeployRepository: { projectId },
    },
  });
}

export class TrustedDeploySettingsError extends Error {}

export async function saveTrustedDeployEnvironment(
  projectId: string,
  input: {
    runtimeEnvironmentId: string;
    repositoryUpdatedAt: string;
    type: "STAGING" | "PREVIEW" | "PRODUCTION";
  } & z.input<typeof TrustedDeployPolicy>,
  db: PrismaClientOrTransaction = prisma
) {
  const policy = TrustedDeployPolicy.parse(input);
  const result = await $transaction(
    db,
    "saveTrustedDeployEnvironment",
    async (tx) => {
      const environment = await tx.runtimeEnvironment.findFirst({
        where: {
          id: input.runtimeEnvironmentId,
          projectId,
          type: input.type,
          parentEnvironmentId: null,
          archivedAt: null,
        },
        select: { id: true },
      });
      if (!environment) {
        throw new TrustedDeploySettingsError(
          "Environment not found. Enable it from the environment menu first."
        );
      }
      const repository = await tx.trustedDeployRepository.findFirst({ where: { projectId } });
      if (!repository) throw new TrustedDeploySettingsError("Save the repository first.");
      if (input.repositoryUpdatedAt !== repository.updatedAt.toISOString()) {
        throw new TrustedDeploySettingsError(
          "Repository settings changed. Reload and review the repository identity before saving this grant."
        );
      }
      await upsertTrustedDeployGrant(tx, repository.id, environment.id, policy);
      return { saved: true };
    },
    { isolationLevel: "Serializable", maxRetries: 3 }
  );
  if (!result) throw new Error("Could not save trusted deploy grant.");
}
