import { json } from "@remix-run/server-runtime";
import { z } from "zod";
import { prisma } from "~/db.server";
import { isTrustedDeploysEnabled } from "./enabled.server";

export const trustedDeployEnvironmentTypes = {
  staging: "STAGING",
  preview: "PREVIEW",
  prod: "PRODUCTION",
} as const;

export const TrustedPublishingEnvironmentName = z.enum(["staging", "preview", "prod"]);
export type TrustedPublishingEnvironmentName = z.infer<typeof TrustedPublishingEnvironmentName>;

export async function resolveTrustedPublishingAuthContext({ projectRef }: { projectRef: string }) {
  const project = await prisma.project.findFirst({
    where: { externalRef: projectRef, deletedAt: null },
    select: { id: true, organizationId: true },
  });
  return project ? { organizationId: project.organizationId, projectId: project.id } : {};
}

export async function findTrustedPublishingProject(
  projectRef: string,
  authentication: { userId: string; userActor?: { environmentId?: string | null } }
) {
  if (!isTrustedDeploysEnabled()) {
    throw json({ error: "Not found" }, { status: 404 });
  }
  if (authentication.userActor?.environmentId) {
    throw json(
      { error: "Environment-scoped tokens can't manage trusted publishing." },
      { status: 403 }
    );
  }
  const project = await prisma.project.findFirst({
    where: {
      externalRef: projectRef,
      deletedAt: null,
      organization: { deletedAt: null, members: { some: { userId: authentication.userId } } },
    },
    select: { id: true },
  });
  if (!project) {
    throw json({ error: "Project not found" }, { status: 404 });
  }
  return project;
}

export async function findTrustedPublishingEnvironment(
  projectId: string,
  name: TrustedPublishingEnvironmentName
) {
  const environment = await prisma.runtimeEnvironment.findFirst({
    where: {
      projectId,
      type: trustedDeployEnvironmentTypes[name],
      parentEnvironmentId: null,
      archivedAt: null,
    },
    select: { id: true },
  });
  if (!environment) {
    throw json({ error: `Environment ${name} not found` }, { status: 404 });
  }
  return { id: environment.id, type: trustedDeployEnvironmentTypes[name] };
}

export async function getTrustedPublishingConfig(projectId: string) {
  const [repository, environments] = await prisma.$transaction([
    prisma.trustedDeployRepository.findFirst({ where: { projectId } }),
    prisma.runtimeEnvironment.findMany({
      where: {
        projectId,
        parentEnvironmentId: null,
        archivedAt: null,
        type: { not: "DEVELOPMENT" },
      },
      orderBy: { createdAt: "asc" },
      select: {
        type: true,
        trustedDeployGrant: {
          select: {
            enabled: true,
            scope: true,
            scopeValue: true,
            additionalClaims: true,
            updatedAt: true,
          },
        },
      },
    }),
  ]);

  const grants: Partial<
    Record<
      TrustedPublishingEnvironmentName,
      NonNullable<(typeof environments)[number]["trustedDeployGrant"]> | null
    >
  > = {};
  for (const name of TrustedPublishingEnvironmentName.options) {
    const environment = environments.find((e) => e.type === trustedDeployEnvironmentTypes[name]);
    if (environment) grants[name] = environment.trustedDeployGrant;
  }

  return {
    repository: repository
      ? {
          issuer: repository.issuer,
          repositoryOwner: repository.repositoryOwner,
          repositoryName: repository.repositoryName,
          repositoryId: repository.repositoryId,
          repositoryOwnerId: repository.repositoryOwnerId,
          updatedAt: repository.updatedAt,
        }
      : null,
    environments: grants,
  };
}

export async function readJsonBody(request: Request) {
  try {
    return { ok: true as const, body: (await request.json()) as unknown };
  } catch {
    return { ok: false as const, response: json({ error: "Invalid JSON" }, { status: 400 }) };
  }
}
