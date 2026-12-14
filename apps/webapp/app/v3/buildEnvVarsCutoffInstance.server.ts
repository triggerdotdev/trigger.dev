import type { RuntimeEnvironmentType } from "@trigger.dev/database";
import type { ApiKeyPresetOptions } from "@trigger.dev/plugins";
import type { HostRbacController } from "@trigger.dev/rbac";
import { type PrismaClientOrTransaction, prisma } from "~/db.server";
import { env } from "~/env.server";
import { rbac } from "~/services/rbac.server";
import { apiKeyPresetOptionsFor, parseBuildEnvVarsCutoff } from "./buildEnvVarsCutoff.server";
import { deployCliVersionPolicy } from "./cliVersionPolicyInstance.server";

const globalCutoff = parseBuildEnvVarsCutoff(env.DEPLOY_KEYS_BUILD_ENVVARS_ONLY_FROM);

type PresetOptionsDependencies = {
  prismaClient?: Pick<PrismaClientOrTransaction, "organization">;
  cutoff?: Date;
  now?: Date;
};

export async function apiKeyPresetOptions(
  organizationId: string,
  envType: RuntimeEnvironmentType,
  { prismaClient = prisma, cutoff = globalCutoff, now }: PresetOptionsDependencies = {}
): Promise<Required<ApiKeyPresetOptions>> {
  // Development has no builds: /build-envvars refuses it, so its keys keep reading every variable.
  if (!cutoff || envType === "DEVELOPMENT") return { deployReadsBuildEnvVarsOnly: false };

  const org = await prismaClient.organization.findFirst({
    where: { id: organizationId },
    select: { id: true, featureFlags: true },
  });
  const flags = org ?? { id: organizationId, featureFlags: null };
  return apiKeyPresetOptionsFor(flags, cutoff, {
    cliEnforcedFrom: deployCliVersionPolicy(flags)?.enforcedFrom,
    now,
  });
}

export async function organizationApiKeyAccessOptions(
  organizationId: string,
  envType: RuntimeEnvironmentType,
  {
    rbacController = rbac,
    ...dependencies
  }: PresetOptionsDependencies & {
    rbacController?: Pick<HostRbacController, "apiKeyAccessOptions">;
  } = {}
) {
  return rbacController.apiKeyAccessOptions(
    organizationId,
    await apiKeyPresetOptions(organizationId, envType, dependencies)
  );
}
