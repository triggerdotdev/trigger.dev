import type { RuntimeEnvironmentType } from "@trigger.dev/database";
import { CUSTOM_API_KEY_PRESET_ID } from "@trigger.dev/plugins";
import { typedjson } from "remix-typedjson";
import { z } from "zod";
import { MAX_API_KEY_TASK_IDENTIFIERS } from "~/consts";
import { prisma } from "~/db.server";
import { env } from "~/env.server";
import {
  createEnvironmentApiKey,
  duplicateEnvironmentApiKey,
  isApiKeyUserError,
  revokeEnvironmentApiKey,
  revokePreviousRootApiKey,
  updateEnvironmentApiKeyAccess,
  updateEnvironmentApiKeyDescription,
  updateEnvironmentApiKeyIpRanges,
} from "~/models/api-key.server";
import {
  redirectWithErrorMessage,
  redirectWithSuccessMessage,
  typedJsonWithErrorMessage,
  typedJsonWithSuccessMessage,
} from "~/models/message.server";
import { findProjectBySlug } from "~/models/project.server";
import { rootKeyInjectionReadiness } from "~/presenters/v3/rootKeyInjectionReadiness.server";
import { findEnvironmentBySlug } from "~/models/runtimeEnvironment.server";
import {
  API_KEY_PRESET_PERMISSION_MESSAGE,
  canManageApiKeyPresets,
  validateApiKeyAccess,
} from "~/services/apiKeyPresetValidation.server";
import { auditLogs } from "~/services/auditLogs/auditLogs.server";
import { getImpersonationState } from "~/services/impersonation.server";
import { logger } from "~/services/logger.server";
import { resolveProjectAuthScope } from "~/services/projectAuthScope.server";
import { rbac } from "~/services/rbac.server";
import { rotatePublicJwtKey } from "~/services/serverSigningKeys.server";
import { dashboardAction } from "~/services/routeBuilders/dashboardBuilder";
import { ApiKeyNoteField } from "~/utils/apiKeyNote";
import { EnvironmentParamSchema } from "~/utils/pathBuilder";
import { splitIpRangesInput } from "~/utils/ipRangeEntries";
import { organizationApiKeyAccessOptions } from "~/v3/buildEnvVarsCutoffInstance.server";
import { rootKeyInjectionSettingsEnabled } from "~/v3/services/worker/rootKeyInjectionPolicy.server";
import { orgFlags } from "~/v3/featureFlags.server";

const CapabilitiesField = z
  .string()
  .optional()
  .transform((value, ctx) => {
    if (!value) return undefined;
    try {
      return z.record(z.string(), z.string()).parse(JSON.parse(value));
    } catch {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Invalid capabilities" });
      return z.NEVER;
    }
  });

const AccessFields = {
  presetId: z.string().trim().min(1),
  capabilities: CapabilitiesField,
  taskScope: z.enum(["all", "selected"]).optional(),
  taskIdentifiers: z
    .array(z.string().trim().min(1, "Task identifiers cannot be blank"))
    .max(MAX_API_KEY_TASK_IDENTIFIERS, {
      message: `You can select at most ${MAX_API_KEY_TASK_IDENTIFIERS} tasks`,
    })
    .default([]),
};

const CreateApiKeySchema = z.object({
  action: z.literal("create"),
  name: z.string().trim().min(1).max(64),
  description: ApiKeyNoteField,
  expiresAt: z.preprocess(
    (value) => (value === "" || value === undefined ? undefined : value),
    z.coerce
      .date()
      .refine((date) => date.getTime() > Date.now(), "Expiration must be in the future")
      .optional()
  ),
  ...AccessFields,
  allowedIpRanges: z.string().optional(),
});

const ApiKeyActionSchema = z.discriminatedUnion("action", [
  CreateApiKeySchema,
  z.object({
    action: z.literal("set-root-key-injection"),
    disabled: z.enum(["true", "false"]).transform((value) => value === "true"),
  }),
  z.object({ action: z.literal("duplicate"), apiKeyId: z.string().min(1) }),
  z.object({ action: z.literal("revoke"), apiKeyId: z.string().min(1) }),
  z.object({ action: z.literal("revoke-previous-root-key"), revokedApiKeyId: z.string().min(1) }),
  z.object({ action: z.literal("revoke-public-tokens") }),
  z.object({ action: z.literal("update-access"), apiKeyId: z.string().min(1), ...AccessFields }),
  z.object({
    action: z.literal("update-description"),
    apiKeyId: z.string().min(1),
    description: ApiKeyNoteField,
  }),
  z.object({
    action: z.literal("update-ip-ranges"),
    apiKeyId: z.string().min(1),
    allowedIpRanges: z.string().default(""),
  }),
  z.object({
    action: z.literal("save-preset"),
    name: z.string(),
    description: z.string().default(""),
    capabilities: CapabilitiesField,
    limitsTasks: z
      .string()
      .optional()
      .transform((value) => value === "true"),
  }),
  z.object({ action: z.literal("delete-preset"), presetId: z.string().min(1) }),
]);

const DIALOG_ACTIONS = new Set(["create", "update-access", "save-preset", "delete-preset"]);

export type ApiKeyActionData =
  | { ok: true; action: "create"; apiKey: string }
  | { ok: true; action: "duplicate"; apiKey: string; name: string }
  | { ok: true; action: "update-access"; apiKeyId: string }
  | { ok: true; action: "save-preset"; presetId: string }
  | { ok: true; action: "delete-preset"; presetId: string }
  | { ok: false; error: string };

export async function canManageOrganizationPresets(
  request: Request,
  userId: string,
  organizationId: string | undefined
) {
  if (!organizationId) return false;
  const auth = await rbac.authenticateSession(request, { userId, organizationId });
  return auth.ok && canManageApiKeyPresets(auth.ability);
}

async function presetsToValidate(
  organizationId: string,
  envType: RuntimeEnvironmentType,
  presetId: string | undefined
) {
  if (presetId === CUSTOM_API_KEY_PRESET_ID) {
    return (await rbac.isUsingPlugin()) ? [] : null;
  }
  return (await organizationApiKeyAccessOptions(organizationId, envType))?.presets ?? null;
}

export const apiKeysAction = dashboardAction(
  {
    params: EnvironmentParamSchema,
    context: (params) => resolveProjectAuthScope(params.organizationSlug, params.projectParam),
    // The environment tier is only known after resolving the route params,
    // so write:apiKeys is enforced in the handler before any mutation.
  },
  async ({ request, params, user, ability }) => {
    if (request.method.toUpperCase() !== "POST") {
      throw new Response("Method Not Allowed", { status: 405 });
    }

    const project = await findProjectBySlug(params.organizationSlug, params.projectParam, user.id);
    if (!project) {
      throw new Response("Project not found", { status: 404 });
    }

    const environment = await findEnvironmentBySlug(project.id, params.envParam, user.id);
    if (!environment) {
      throw new Response("Environment not found", { status: 404 });
    }

    if (!ability.can("write", { type: "apiKeys", envType: environment.type })) {
      return typedJsonWithErrorMessage(
        { ok: false as const, error: "You don't have permission to manage these API keys." },
        request,
        "You don't have permission to manage these API keys."
      );
    }

    const formData = await request.formData();
    const hasTaskParameters = formData.has("taskScope") || formData.has("taskIdentifiers");
    const submission = ApiKeyActionSchema.safeParse({
      ...Object.fromEntries(formData),
      taskIdentifiers: formData.getAll("taskIdentifiers"),
    });
    if (!submission.success) {
      const error = submission.error.issues[0]?.message ?? "Invalid API key request";
      if (DIALOG_ACTIONS.has(String(formData.get("action")))) {
        return typedjson({ ok: false as const, error });
      }
      return typedJsonWithErrorMessage({ ok: false as const, error }, request, error);
    }

    const keyEnvironmentId = environment.parentEnvironmentId ?? environment.id;
    const returnPath = `${new URL(request.url).pathname}${new URL(request.url).search}`;

    try {
      switch (submission.data.action) {
        case "set-root-key-injection": {
          const { disabled } = submission.data;
          const isProduction = environment.type === "PRODUCTION";
          if (
            (isProduction
              ? !ability.can("manage", { type: "project" })
              : project.rootKeyInjectionDisabledAt !== null) ||
            environment.parentEnvironmentId ||
            !(await rootKeyInjectionSettingsEnabled(orgFlags(environment.organization))) ||
            (await getImpersonationState(request, user.id)).isImpersonating
          ) {
            return redirectWithErrorMessage(
              returnPath,
              request,
              "You can't change root key injection for this environment."
            );
          }
          if (disabled && !env.RUN_TOKEN_ISSUER_URL) {
            return redirectWithErrorMessage(returnPath, request, "Run tokens aren't configured.");
          }

          if (disabled) {
            const readiness = await rootKeyInjectionReadiness(
              prisma,
              environment,
              project.id,
              ability
            );
            if (readiness?.blocked)
              return redirectWithErrorMessage(returnPath, request, readiness.message);
          }

          const data = { rootKeyInjectionDisabledAt: disabled ? new Date() : null };
          const where = {
            id: isProduction ? project.id : environment.id,
            rootKeyInjectionDisabledAt: disabled ? null : { not: null },
          };
          const { count } = isProduction
            ? await prisma.project.updateMany({ where, data })
            : await prisma.runtimeEnvironment.updateMany({ where, data });
          if (count > 0) {
            auditLogs.record({
              category: "credentials",
              action: "api_key.root_injection_changed",
              organizationId: environment.organizationId,
              projectId: project.id,
              environmentId: isProduction ? undefined : environment.id,
              environmentType: environment.type,
              target: isProduction
                ? { type: "project", id: project.id, name: project.name }
                : { type: "environment", id: environment.id, name: environment.slug },
              changes: { rootKeyInjectionDisabled: { before: !disabled, after: disabled } },
            });
          }
          return redirectWithSuccessMessage(
            returnPath,
            request,
            disabled ? "Root key injection disabled" : "Root key injection enabled"
          );
        }
        case "create": {
          const access = validateApiKeyAccess({
            presets: await presetsToValidate(
              project.organizationId,
              environment.type,
              submission.data.presetId
            ),
            ...submission.data,
            hasTaskParameters,
          });
          const result = await createEnvironmentApiKey({
            environmentId: keyEnvironmentId,
            taskEnvironmentId: environment.id,
            userId: user.id,
            name: submission.data.name,
            description: submission.data.description,
            expiresAt: submission.data.expiresAt,
            ...access,
            allowedIpRanges: splitIpRangesInput(submission.data.allowedIpRanges),
          });

          return typedJsonWithSuccessMessage(
            {
              ok: true as const,
              action: "create" as const,
              apiKey: result.plaintext,
            },
            request,
            `Created ${submission.data.name} API key`
          );
        }
        case "duplicate": {
          const result = await duplicateEnvironmentApiKey({
            environmentId: keyEnvironmentId,
            userId: user.id,
            apiKeyId: submission.data.apiKeyId,
          });

          return typedJsonWithSuccessMessage(
            {
              ok: true as const,
              action: "duplicate" as const,
              apiKey: result.plaintext,
              name: result.apiKey.name,
            },
            request,
            `Created ${result.apiKey.name} API key`
          );
        }
        case "update-access": {
          const access = validateApiKeyAccess({
            presets: await presetsToValidate(
              project.organizationId,
              environment.type,
              submission.data.presetId
            ),
            ...submission.data,
            hasTaskParameters,
          });
          await updateEnvironmentApiKeyAccess({
            environmentId: keyEnvironmentId,
            taskEnvironmentId: environment.id,
            userId: user.id,
            apiKeyId: submission.data.apiKeyId,
            ...access,
          });

          return typedJsonWithSuccessMessage(
            {
              ok: true as const,
              action: "update-access" as const,
              apiKeyId: submission.data.apiKeyId,
            },
            request,
            "API key access updated"
          );
        }
        case "save-preset": {
          if (!(await canManageOrganizationPresets(request, user.id, project.organizationId))) {
            return typedjson({ ok: false as const, error: API_KEY_PRESET_PERMISSION_MESSAGE });
          }
          const result = await rbac.createApiKeyPreset({
            organizationId: project.organizationId,
            name: submission.data.name,
            description: submission.data.description,
            capabilities: submission.data.capabilities ?? {},
            limitsTasks: submission.data.limitsTasks,
            createdById: user.id,
          });
          if (!result.ok) {
            return typedjson({ ok: false as const, error: result.error });
          }
          return typedJsonWithSuccessMessage(
            { ok: true as const, action: "save-preset" as const, presetId: result.preset.id },
            request,
            `Saved ${result.preset.label} preset`
          );
        }
        case "delete-preset": {
          if (!(await canManageOrganizationPresets(request, user.id, project.organizationId))) {
            return typedjson({ ok: false as const, error: API_KEY_PRESET_PERMISSION_MESSAGE });
          }
          const result = await rbac.deleteApiKeyPreset({
            organizationId: project.organizationId,
            presetId: submission.data.presetId,
          });
          if (!result.ok) {
            return typedjson({ ok: false as const, error: result.error });
          }
          return typedJsonWithSuccessMessage(
            {
              ok: true as const,
              action: "delete-preset" as const,
              presetId: submission.data.presetId,
            },
            request,
            "Preset deleted"
          );
        }
        case "revoke": {
          await revokeEnvironmentApiKey({
            environmentId: keyEnvironmentId,
            apiKeyId: submission.data.apiKeyId,
            userId: user.id,
          });

          return redirectWithSuccessMessage(returnPath, request, "API key revoked");
        }
        case "revoke-previous-root-key": {
          const revoked = await revokePreviousRootApiKey({
            environmentId: keyEnvironmentId,
            revokedApiKeyId: submission.data.revokedApiKeyId,
            userId: user.id,
          });
          return revoked
            ? redirectWithSuccessMessage(returnPath, request, "Previous secret key revoked")
            : redirectWithErrorMessage(returnPath, request, "That key had already stopped working");
        }
        case "revoke-public-tokens": {
          // Branches sign with their parent's keys, so this revokes the whole family's tokens.
          const revoked = await rotatePublicJwtKey(environment);
          if (revoked) {
            auditLogs.record({
              category: "credentials",
              action: "public_tokens.revoked",
              organizationId: environment.organizationId,
              projectId: project.id,
              environmentId: keyEnvironmentId,
              environmentType: environment.type,
              target: { type: "environment", id: keyEnvironmentId, name: environment.slug },
            });
          }
          return redirectWithSuccessMessage(returnPath, request, "Public access tokens revoked");
        }
        case "update-description": {
          const note = await updateEnvironmentApiKeyDescription({
            environmentId: keyEnvironmentId,
            apiKeyId: submission.data.apiKeyId,
            description: submission.data.description,
          });

          return redirectWithSuccessMessage(
            returnPath,
            request,
            note ? "API key note updated" : "API key note removed"
          );
        }
        case "update-ip-ranges": {
          await updateEnvironmentApiKeyIpRanges({
            environmentId: keyEnvironmentId,
            apiKeyId: submission.data.apiKeyId,
            allowedIpRanges: splitIpRangesInput(submission.data.allowedIpRanges),
          });

          return redirectWithSuccessMessage(returnPath, request, "Allowed IP addresses updated");
        }
      }
    } catch (error) {
      if (!isApiKeyUserError(error)) {
        logger.error("API keys action failed", {
          action: submission.data.action,
          environmentId: keyEnvironmentId,
          error,
        });
      }
      const message = error instanceof Error ? error.message : "Unable to update API keys";

      if (DIALOG_ACTIONS.has(submission.data.action)) {
        return typedjson({ ok: false as const, error: message });
      }

      return redirectWithErrorMessage(returnPath, request, message);
    }
  }
);
