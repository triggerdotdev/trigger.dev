import { type RuntimeEnvironment } from "@trigger.dev/database";
import {
  type ApiKeyCapabilityCatalogue,
  type ApiKeyCapabilityMap,
  apiKeyCapabilityDifferences,
  apiKeyCapabilitiesForKey,
  CUSTOM_API_KEY_PRESET_ID,
} from "@trigger.dev/plugins";
import { scopesGrantFullAccess, type HostRbacController } from "@trigger.dev/rbac";
import { type PrismaReplicaClient, $replica } from "~/db.server";
import { type Project } from "~/models/project.server";
import { type User } from "~/models/user.server";
import { rbac } from "~/services/rbac.server";
import { isChecksummedApiKey } from "@trigger.dev/core/v3/apiKeys";
import { isGranted, narrowsToBuildEnvVars } from "~/utils/apiKeyAccess";
import { obfuscateApiKey } from "~/utils/apiKeys";
import { serverSigningEnabled } from "~/services/publicJwtSigning.server";
import { organizationApiKeyAccessOptions } from "~/v3/buildEnvVarsCutoffInstance.server";
import { rootKeyInjectionSettingsEnabled } from "~/v3/services/worker/rootKeyInjectionPolicy.server";
import { orgFlags } from "~/v3/featureFlags.server";

type ApiKeyPolicyPresenter = Pick<
  HostRbacController,
  "apiKeyAccessOptions" | "describeApiKeyPolicy"
>;

export class ApiKeysPresenter {
  // Read-only presenter for a dashboard page — all queries below are reads, so
  // default to the replica and keep this off the writer.
  #prismaClient: PrismaReplicaClient;
  #rbac: ApiKeyPolicyPresenter;
  #presetOptions: { cutoff?: Date; now?: Date };

  constructor(
    prismaClient: PrismaReplicaClient = $replica,
    rbacController: ApiKeyPolicyPresenter = rbac,
    presetOptions: { cutoff?: Date; now?: Date } = {}
  ) {
    this.#prismaClient = prismaClient;
    this.#rbac = rbacController;
    this.#presetOptions = presetOptions;
  }

  public async call({
    userId,
    organizationSlug,
    projectSlug,
    environmentSlug,
    showRevoked = false,
  }: {
    userId: User["id"];
    organizationSlug: string;
    projectSlug: Project["slug"];
    environmentSlug: RuntimeEnvironment["slug"];
    showRevoked?: boolean;
  }) {
    const environment = await this.#prismaClient.runtimeEnvironment.findFirst({
      select: {
        id: true,
        type: true,
        slug: true,
        branchName: true,
        parentEnvironmentId: true,
        taskIdentifiers: {
          where: { isInLatestDeployment: true },
          orderBy: { slug: "asc" },
          select: { slug: true },
        },
        project: { select: { id: true, rootKeyInjectionDisabledAt: true } },
        organizationId: true,
        organization: { select: { id: true, featureFlags: true } },
      },
      where: {
        project: { slug: projectSlug, organization: { slug: organizationSlug } },
        organization: { slug: organizationSlug, members: { some: { userId } } },
        slug: environmentSlug,
        OR: [{ type: { not: "DEVELOPMENT" } }, { type: "DEVELOPMENT", orgMember: { userId } }],
      },
    });

    if (!environment) {
      throw new Error("Environment not found");
    }

    const keyEnvironmentId = environment.parentEnvironmentId ?? environment.id;

    const [keyEnvironment, vercelIntegration, showRootKeyInjectionSettings] = await Promise.all([
      this.#prismaClient.runtimeEnvironment.findFirstOrThrow({
        where: { id: keyEnvironmentId },
        select: {
          id: true,
          apiKey: true,
          type: true,
          rootKeyInjectionDisabledAt: true,
          // Quarantined previous root keys: they still trigger tasks until `expiresAt`.
          revokedApiKeys: {
            where: { quarantinedAt: { not: null }, expiresAt: { gt: new Date() } },
            orderBy: { expiresAt: "desc" },
            select: { id: true, apiKey: true, expiresAt: true, createdAt: true, lastUsedAt: true },
          },
          apiKeys: {
            where: {
              revokedAt: showRevoked ? undefined : null,
              issuedBy: "USER",
            },
            orderBy: { createdAt: "desc" },
            select: {
              id: true,
              name: true,
              description: true,
              lastFour: true,
              presetId: true,
              scopes: true,
              lastUsedAt: true,
              lastUsedIp: true,
              allowedIpRanges: true,
              revokedAt: true,
              expiresAt: true,
              quarantineExpiresAt: true,
              createdAt: true,
              createdBy: {
                select: {
                  id: true,
                  email: true,
                  name: true,
                  displayName: true,
                },
              },
            },
          },
        },
      }),
      this.#prismaClient.organizationProjectIntegration.findFirst({
        where: {
          projectId: environment.project.id,
          deletedAt: null,
          organizationIntegration: { service: "VERCEL", deletedAt: null },
        },
        select: { id: true },
      }),
      rootKeyInjectionSettingsEnabled(orgFlags(environment.organization), this.#prismaClient),
    ]);

    const [accessOptions, policyDescriptions, revokedUserKey] = await Promise.all([
      organizationApiKeyAccessOptions(environment.organizationId, environment.type, {
        prismaClient: this.#prismaClient,
        rbacController: this.#rbac,
        ...this.#presetOptions,
      }),
      Promise.all(
        keyEnvironment.apiKeys.map((apiKey) =>
          this.#rbac.describeApiKeyPolicy({
            presetId: apiKey.presetId,
            scopes: apiKey.scopes,
          })
        )
      ),
      keyEnvironment.apiKeys.length === 0 && !showRevoked
        ? this.#prismaClient.apiKey.findFirst({
            where: {
              runtimeEnvironmentId: keyEnvironmentId,
              issuedBy: "USER",
              revokedAt: { not: null },
            },
            select: { id: true },
          })
        : null,
    ]);
    const presets = accessOptions?.presets ?? null;
    const capabilityCatalogue = accessOptions?.catalogue ?? null;
    const presetsById = new Map(presets?.map((preset) => [preset.id, preset]));
    const {
      taskIdentifiers,
      organization: _organization,
      organizationId: _organizationId,
      ...environmentData
    } = environment;
    const rootApiKey =
      keyEnvironment.apiKey === null
        ? null
        : {
            id: keyEnvironment.id,
            name: "Root API key",
            obfuscated: obfuscateApiKey(keyEnvironment.type, keyEnvironment.apiKey.slice(-4)),
            // "Legacy" marks the older key format, not root keys as such.
            isLegacyFormat: !isChecksummedApiKey(keyEnvironment.apiKey),
          };

    const quarantinedRootApiKeys = keyEnvironment.revokedApiKeys.map((revoked) => ({
      id: revoked.id,
      obfuscated: obfuscateApiKey(keyEnvironment.type, revoked.apiKey.slice(-4)),
      quarantineExpiresAt: revoked.expiresAt,
      replacedAt: revoked.createdAt,
      lastUsedAt: revoked.lastUsedAt,
    }));

    return {
      environment: {
        ...environmentData,
        project: { id: environment.project.id },
        keyEnvironmentId,
      },
      rootKeyInjection:
        rootApiKey && showRootKeyInjectionSettings
          ? {
              disabled:
                environment.project.rootKeyInjectionDisabledAt !== null ||
                keyEnvironment.rootKeyInjectionDisabledAt !== null,
              projectWide: environment.project.rootKeyInjectionDisabledAt !== null,
              inherited: environment.parentEnvironmentId !== null,
            }
          : null,
      availableTasks: taskIdentifiers.map((task) => task.slug),
      // Only server-signed public tokens can be revoked without regenerating the root key.
      canRevokePublicTokens: !rootApiKey || serverSigningEnabled(environment),
      rootApiKey,
      quarantinedRootApiKeys,
      hasCreatedApiKey: keyEnvironment.apiKeys.length > 0 || revokedUserKey !== null,
      apiKeys: keyEnvironment.apiKeys.map((apiKey, index) => {
        const { presetId, scopes, ...apiKeyData } = apiKey;
        const description = policyDescriptions[index];
        const preset = presetId ? presetsById.get(presetId) : undefined;
        const isFullAccess = scopesGrantFullAccess(scopes);
        const isCustom = !preset && !(presetId === null && isFullAccess);
        const presetAccess = preset
          ? presetAccessFor(capabilityCatalogue, preset, description.taskIdentifiers)
          : undefined;
        const differences =
          capabilityCatalogue && presetAccess && description.capabilities
            ? apiKeyCapabilityDifferences(
                capabilityCatalogue.capabilities,
                description.capabilities,
                presetAccess
              )
            : [];
        const narrows =
          !!capabilityCatalogue &&
          !!presetAccess &&
          narrowsToBuildEnvVars(capabilityCatalogue, description.capabilities ?? {}, presetAccess);
        const followsPreset = !holdsHiddenArea(capabilityCatalogue, description.capabilities);
        const matchesPreset =
          preset !== undefined &&
          differences.length === 0 &&
          (description.unmatchedScopes?.length ?? 0) === 0;

        return {
          ...apiKeyData,
          access: {
            presetId,
            label: preset?.label ?? (isCustom ? "Custom" : "Full access"),
            isCustom,
            isOrganizationPreset: preset?.source === "organization",
            // A saved preset the key was made from has since been deleted.
            presetDeleted:
              presets !== null &&
              presetId !== null &&
              presetId !== CUSTOM_API_KEY_PRESET_ID &&
              preset === undefined,
            taskIdentifiers: description.taskIdentifiers,
            fullAccess: isFullAccess,
            capabilities: description.capabilities,
            unmatchedScopes: description.unmatchedScopes,
            usesTaskSelection:
              preset?.usesTaskSelection ?? description.taskIdentifiers !== undefined,
            drift: followsPreset ? differences.filter((difference) => difference.gains) : [],
            narrowsToBuildEnvVars: followsPreset && narrows,
            matchesPreset,
            readsAllEnvVars: presetId === "DEPLOY_ONLY" && narrows,
          },
          obfuscated: obfuscateApiKey(keyEnvironment.type, apiKey.lastFour, "additional"),
        };
      }),
      presets:
        presets?.map(({ scopes, ...preset }) => ({
          ...preset,
          fullAccess: scopesGrantFullAccess(scopes),
        })) ?? null,
      capabilityCatalogue,
      hasVercelIntegration: vercelIntegration !== null,
    };
  }
}

// A key with an area new keys can't get predates a rollback; following the preset would widen it.
function holdsHiddenArea(
  catalogue: ApiKeyCapabilityCatalogue | null,
  capabilities: ApiKeyCapabilityMap | undefined
): boolean {
  return (
    !!capabilities &&
    !!catalogue?.capabilities.some(
      (capability) => capability.hidden && isGranted(capabilities, capability.id)
    )
  );
}

function presetAccessFor(
  catalogue: ApiKeyCapabilityCatalogue | null,
  preset: { id: string; capabilities?: ApiKeyCapabilityMap },
  taskIdentifiers: string[] | undefined
): ApiKeyCapabilityMap | undefined {
  if (!catalogue || !preset.capabilities || preset.id === CUSTOM_API_KEY_PRESET_ID) {
    return undefined;
  }
  return apiKeyCapabilitiesForKey(catalogue.capabilities, preset.capabilities, taskIdentifiers);
}
