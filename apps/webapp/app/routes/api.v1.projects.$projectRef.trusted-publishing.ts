import { json } from "@remix-run/server-runtime";
import { TrustedDeployPolicy, TrustedDeployRepositorySettings } from "@trigger.dev/core/v3";
import { z } from "zod";
import { fromZodError } from "zod-validation-error";
import { Prisma } from "@trigger.dev/database";
import {
  createActionPATApiRoute,
  createLoaderPATApiRoute,
} from "~/services/routeBuilders/apiBuilder.server";
import {
  findTrustedPublishingEnvironment,
  findTrustedPublishingProject,
  getTrustedPublishingConfig,
  readJsonBody,
  resolveTrustedPublishingAuthContext,
  TrustedPublishingEnvironmentName,
} from "~/services/trustedDeploys/api.server";
import {
  replaceTrustedDeployConfiguration,
  TrustedDeploySettingsError,
  type TrustedDeployEnvironmentGrantInput,
} from "~/services/trustedDeploys/settings.server";

const ParamsSchema = z.object({
  projectRef: z.string(),
});

const GrantRequestBody = z
  .object({
    scope: z.unknown(),
    scopeValue: z.unknown().optional(),
    additionalClaims: z.unknown().optional(),
  })
  .strict();

const ReplaceRequestBody = z
  .object({
    repository: z.unknown(),
    environments: z
      .object({
        staging: GrantRequestBody.nullable().optional(),
        preview: GrantRequestBody.nullable().optional(),
        prod: GrantRequestBody.nullable().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const loader = createLoaderPATApiRoute(
  {
    params: ParamsSchema,
    context: resolveTrustedPublishingAuthContext,
    authorization: { action: "manage", resource: () => ({ type: "project" }) },
  },
  async ({ params, authentication }) => {
    const project = await findTrustedPublishingProject(params.projectRef, authentication);
    return json(await getTrustedPublishingConfig(project.id));
  }
);

export const action = createActionPATApiRoute(
  {
    method: ["PUT"],
    params: ParamsSchema,
    context: resolveTrustedPublishingAuthContext,
    authorization: { action: "manage", resource: () => ({ type: "project" }) },
  },
  async ({ request, params, authentication }) => {
    const project = await findTrustedPublishingProject(params.projectRef, authentication);

    const raw = await readJsonBody(request);
    if (!raw.ok) return raw.response;
    const body = ReplaceRequestBody.safeParse(raw.body);
    if (!body.success) {
      return json({ error: fromZodError(body.error).toString() }, { status: 400 });
    }
    const repository = TrustedDeployRepositorySettings.strict().safeParse(body.data.repository);
    if (!repository.success) {
      return json({ error: fromZodError(repository.error).toString() }, { status: 400 });
    }

    const policies: { name: TrustedPublishingEnvironmentName; policy: unknown }[] = [];
    for (const name of TrustedPublishingEnvironmentName.options) {
      const grant = body.data.environments?.[name];
      if (!grant) continue;
      const policy = TrustedDeployPolicy.safeParse({
        scope: grant.scope,
        scopeValue: grant.scopeValue === undefined ? null : grant.scopeValue,
        additionalClaims: grant.additionalClaims === undefined ? {} : grant.additionalClaims,
      });
      if (!policy.success) {
        return json({ error: fromZodError(policy.error).toString() }, { status: 400 });
      }
      policies.push({ name, policy: policy.data });
    }

    const grants: TrustedDeployEnvironmentGrantInput[] = [];
    for (const { name, policy } of policies) {
      const environment = await findTrustedPublishingEnvironment(project.id, name);
      grants.push({
        runtimeEnvironmentId: environment.id,
        type: environment.type,
        policy: policy as TrustedDeployEnvironmentGrantInput["policy"],
      });
    }

    try {
      await replaceTrustedDeployConfiguration(project.id, {
        repository: repository.data,
        grants,
      });
    } catch (error) {
      if (error instanceof TrustedDeploySettingsError) {
        return json({ error: error.message }, { status: 409 });
      }
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2034") {
        return json(
          { error: "Trusted publishing settings changed concurrently. Retry the request." },
          { status: 409 }
        );
      }
      throw error;
    }

    return json(await getTrustedPublishingConfig(project.id));
  }
);
