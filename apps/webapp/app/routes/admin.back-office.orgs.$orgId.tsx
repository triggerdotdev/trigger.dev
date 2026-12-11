import { useNavigation, useSearchParams } from "@remix-run/react";
import { useEffect } from "react";
import { z } from "zod";
import { redirect, typedjson, useTypedActionData, useTypedLoaderData } from "remix-typedjson";
import {
  ALLOWED_REGIONS_INTENT,
  ALLOWED_REGIONS_SAVED_VALUE,
  AllowedRegionsSection,
} from "~/components/admin/backOffice/AllowedRegionsSection";
import {
  handleAllowedRegionsAction,
  loadAllowedRegionsProjects,
} from "~/components/admin/backOffice/AllowedRegionsSection.server";
import {
  API_RATE_LIMIT_INTENT,
  API_RATE_LIMIT_SAVED_VALUE,
  ApiRateLimitSection,
} from "~/components/admin/backOffice/ApiRateLimitSection";
import {
  handleApiRateLimitAction,
  resolveEffectiveApiRateLimit,
} from "~/components/admin/backOffice/ApiRateLimitSection.server";
import {
  BATCH_RATE_LIMIT_INTENT,
  BATCH_RATE_LIMIT_SAVED_VALUE,
  BatchRateLimitSection,
} from "~/components/admin/backOffice/BatchRateLimitSection";
import {
  handleBatchRateLimitAction,
  resolveEffectiveBatchRateLimit,
} from "~/components/admin/backOffice/BatchRateLimitSection.server";
import {
  BUFFER_RATE_LIMIT_INTENT,
  BUFFER_RATE_LIMIT_SAVED_VALUE,
  BufferRateLimitSection,
} from "~/components/admin/backOffice/BufferRateLimitSection";
import {
  handleBufferRateLimitAction,
  resolveEffectiveBufferRateLimit,
} from "~/components/admin/backOffice/BufferRateLimitSection.server";
import {
  PLUGIN_INTENT_PREFIX,
  PLUGIN_PANEL_SAVED_VALUE,
  PluginPanelSection,
} from "~/components/admin/backOffice/PluginPanelSection";
import {
  MAX_PROJECTS_INTENT,
  MAX_PROJECTS_SAVED_VALUE,
  MaxProjectsSection,
} from "~/components/admin/backOffice/MaxProjectsSection";
import { handleMaxProjectsAction } from "~/components/admin/backOffice/MaxProjectsSection.server";
import {
  SUPPORT_ACCESS_INTENT,
  SUPPORT_ACCESS_SAVED_VALUE,
  SupportAccessSection,
} from "~/components/admin/backOffice/SupportAccessSection";
import { handleSupportAccessAction } from "~/components/admin/backOffice/SupportAccessSection.server";
import { WEBHOOK_LIMITS_INTENT } from "~/components/admin/backOffice/WebhookLimitsForm";
import {
  WEBHOOK_LIMITS_SAVED_VALUE,
  WebhookLimitsSection,
} from "~/components/admin/backOffice/WebhookLimitsSection";
import { handleWebhookLimitsAction } from "~/components/admin/backOffice/WebhookLimitsSection.server";
import { webhookLimitsFromConfig } from "~/v3/webhookLimits.server";
import { LinkButton } from "~/components/primitives/Buttons";
import { CopyableText } from "~/components/primitives/CopyableText";
import { Header1 } from "~/components/primitives/Headers";
import { Paragraph } from "~/components/primitives/Paragraph";
import { prisma } from "~/db.server";
import {
  getOrganizationAdminPanel,
  performOrganizationAdminAction,
} from "~/services/accessPolicy.server";
import { dashboardAction, dashboardLoader } from "~/services/routeBuilders/dashboardBuilder";

const SAVED_QUERY_KEY = "saved";

const ParamsSchema = z.object({
  orgId: z.string(),
});

export const loader = dashboardLoader(
  { authorization: { requireSuper: true }, params: ParamsSchema },
  async ({ params }) => {
    const orgId = params.orgId;

    const org = await prisma.organization.findFirst({
      where: { id: orgId },
      select: {
        id: true,
        slug: true,
        title: true,
        createdAt: true,
        apiRateLimiterConfig: true,
        batchRateLimitConfig: true,
        bufferRateLimitConfig: true,
        maximumProjectCount: true,
        webhookLimitsConfig: true,
        supportAccessMode: true,
      },
    });

    if (!org) {
      throw new Response(null, { status: 404 });
    }

    const apiEffective = resolveEffectiveApiRateLimit(org.apiRateLimiterConfig);
    const batchEffective = resolveEffectiveBatchRateLimit(org.batchRateLimitConfig);
    const bufferEffective = resolveEffectiveBufferRateLimit(org.bufferRateLimitConfig);

    const webhookLimits = webhookLimitsFromConfig(org.webhookLimitsConfig);
    const pluginPanel = await getOrganizationAdminPanel(org.id);
    const allowedRegionsProjects = await loadAllowedRegionsProjects(org.id);

    return typedjson({
      org,
      allowedRegionsProjects,
      apiEffective,
      batchEffective,
      bufferEffective,
      webhookLimits,
      pluginPanel,
    });
  }
);

export const action = dashboardAction(
  { authorization: { requireSuper: true }, params: ParamsSchema },
  async ({ user, params, request }) => {
    const orgId = params.orgId;

    const formData = await request.formData();
    const intent = formData.get("intent");

    if (typeof intent === "string" && intent.startsWith(PLUGIN_INTENT_PREFIX)) {
      const fields: Record<string, string> = {};
      for (const [name, value] of formData) {
        if (name !== "intent" && typeof value === "string") fields[name] = value;
      }
      const result = await performOrganizationAdminAction({
        organizationId: orgId,
        adminUserId: user.id,
        intent: intent.slice(PLUGIN_INTENT_PREFIX.length),
        fields,
      });
      if (!result.ok) {
        return typedjson(
          { section: PLUGIN_PANEL_SAVED_VALUE, errors: result.errors },
          { status: 400 }
        );
      }
      return redirect(
        `/admin/back-office/orgs/${orgId}?${SAVED_QUERY_KEY}=${PLUGIN_PANEL_SAVED_VALUE}`
      );
    }

    if (intent === SUPPORT_ACCESS_INTENT) {
      const result = await handleSupportAccessAction(formData, orgId, user.id);
      if (!result.ok) {
        return typedjson(
          { section: SUPPORT_ACCESS_SAVED_VALUE, errors: result.errors },
          { status: 400 }
        );
      }
      return redirect(
        `/admin/back-office/orgs/${orgId}?${SAVED_QUERY_KEY}=${SUPPORT_ACCESS_SAVED_VALUE}`
      );
    }

    if (intent === MAX_PROJECTS_INTENT) {
      const result = await handleMaxProjectsAction(formData, orgId, user.id);
      if (!result.ok) {
        return typedjson(
          { section: MAX_PROJECTS_SAVED_VALUE, errors: result.errors },
          { status: 400 }
        );
      }
      return redirect(
        `/admin/back-office/orgs/${orgId}?${SAVED_QUERY_KEY}=${MAX_PROJECTS_SAVED_VALUE}`
      );
    }

    if (intent === ALLOWED_REGIONS_INTENT) {
      const result = await handleAllowedRegionsAction(formData, orgId, user.id);
      if (!result.ok) {
        return typedjson(
          { section: ALLOWED_REGIONS_SAVED_VALUE, errors: result.errors },
          { status: 400 }
        );
      }
      return redirect(
        `/admin/back-office/orgs/${orgId}?${SAVED_QUERY_KEY}=${ALLOWED_REGIONS_SAVED_VALUE}`
      );
    }

    if (intent === WEBHOOK_LIMITS_INTENT) {
      const result = await handleWebhookLimitsAction(formData, orgId, user.id);
      if (!result.ok) {
        return typedjson(
          { section: WEBHOOK_LIMITS_SAVED_VALUE, errors: result.errors },
          { status: 400 }
        );
      }
      return redirect(
        `/admin/back-office/orgs/${orgId}?${SAVED_QUERY_KEY}=${WEBHOOK_LIMITS_SAVED_VALUE}`
      );
    }

    if (intent === API_RATE_LIMIT_INTENT) {
      const result = await handleApiRateLimitAction(formData, orgId, user.id);
      if (!result.ok) {
        return typedjson(
          { section: API_RATE_LIMIT_SAVED_VALUE, errors: result.errors },
          { status: 400 }
        );
      }
      return redirect(
        `/admin/back-office/orgs/${orgId}?${SAVED_QUERY_KEY}=${API_RATE_LIMIT_SAVED_VALUE}`
      );
    }

    if (intent === BATCH_RATE_LIMIT_INTENT) {
      const result = await handleBatchRateLimitAction(formData, orgId, user.id);
      if (!result.ok) {
        return typedjson(
          { section: BATCH_RATE_LIMIT_SAVED_VALUE, errors: result.errors },
          { status: 400 }
        );
      }
      return redirect(
        `/admin/back-office/orgs/${orgId}?${SAVED_QUERY_KEY}=${BATCH_RATE_LIMIT_SAVED_VALUE}`
      );
    }

    if (intent === BUFFER_RATE_LIMIT_INTENT) {
      const result = await handleBufferRateLimitAction(formData, orgId, user.id);
      if (!result.ok) {
        return typedjson(
          { section: BUFFER_RATE_LIMIT_SAVED_VALUE, errors: result.errors },
          { status: 400 }
        );
      }
      return redirect(
        `/admin/back-office/orgs/${orgId}?${SAVED_QUERY_KEY}=${BUFFER_RATE_LIMIT_SAVED_VALUE}`
      );
    }

    return typedjson({ section: null, errors: { intent: ["Unknown intent."] } }, { status: 400 });
  }
);

export default function BackOfficeOrgPage() {
  const {
    org,
    allowedRegionsProjects,
    apiEffective,
    batchEffective,
    bufferEffective,
    webhookLimits,
    pluginPanel,
  } = useTypedLoaderData<typeof loader>();
  const actionData = useTypedActionData<typeof action>();
  const navigation = useNavigation();
  const submittingIntent = navigation.formData?.get("intent");
  const isSubmittingApi = navigation.state !== "idle" && submittingIntent === API_RATE_LIMIT_INTENT;
  const isSubmittingPlugin =
    navigation.state !== "idle" &&
    typeof submittingIntent === "string" &&
    submittingIntent.startsWith(PLUGIN_INTENT_PREFIX);
  const isSubmittingBatch =
    navigation.state !== "idle" && submittingIntent === BATCH_RATE_LIMIT_INTENT;
  const isSubmittingBuffer =
    navigation.state !== "idle" && submittingIntent === BUFFER_RATE_LIMIT_INTENT;
  const isSubmittingMaxProjects =
    navigation.state !== "idle" && submittingIntent === MAX_PROJECTS_INTENT;
  const isSubmittingAllowedRegions =
    navigation.state !== "idle" && submittingIntent === ALLOWED_REGIONS_INTENT;
  const isSubmittingSupportAccess =
    navigation.state !== "idle" && submittingIntent === SUPPORT_ACCESS_INTENT;
  const isSubmittingWebhookLimits =
    navigation.state !== "idle" && submittingIntent === WEBHOOK_LIMITS_INTENT;

  const errorSection = actionData && "section" in actionData ? actionData.section : null;
  const errors =
    actionData && "errors" in actionData
      ? (actionData.errors as Record<string, string[] | undefined>)
      : null;

  const [searchParams, setSearchParams] = useSearchParams();
  const savedSectionRaw = searchParams.get(SAVED_QUERY_KEY);
  // If the action just returned errors for the same section, hide the
  // "Saved." banner so it doesn't render alongside field errors. Suppressing
  // here propagates to every read site (auto-dismiss + JSX comparisons).
  const savedSection = errors && errorSection === savedSectionRaw ? null : savedSectionRaw;

  // Auto-dismiss the "saved" banner after a few seconds.
  useEffect(() => {
    if (!savedSection) return;
    const t = setTimeout(() => {
      setSearchParams(
        (prev) => {
          prev.delete(SAVED_QUERY_KEY);
          return prev;
        },
        { replace: true, preventScrollReset: true }
      );
    }, 3000);
    return () => clearTimeout(t);
  }, [savedSection, setSearchParams]);

  return (
    <div className="flex flex-col gap-6 py-4">
      <div className="flex items-center justify-between">
        <div className="flex flex-col gap-1">
          <Header1>{org.title}</Header1>
          <Paragraph variant="small" className="text-text-dimmed">
            <CopyableText value={org.slug} /> · <CopyableText value={org.id} />
          </Paragraph>
        </div>
        <LinkButton to="/admin/orgs" variant="tertiary/small">
          Back to organizations
        </LinkButton>
      </div>

      {pluginPanel && (
        <PluginPanelSection
          panel={pluginPanel}
          errors={errorSection === PLUGIN_PANEL_SAVED_VALUE ? errors : null}
          savedJustNow={savedSection === PLUGIN_PANEL_SAVED_VALUE}
          isSubmitting={isSubmittingPlugin}
        />
      )}

      <SupportAccessSection
        mode={org.supportAccessMode}
        error={errorSection === SUPPORT_ACCESS_SAVED_VALUE ? errors?.disallowed?.[0] : undefined}
        savedJustNow={savedSection === SUPPORT_ACCESS_SAVED_VALUE}
        isSubmitting={isSubmittingSupportAccess}
      />

      <ApiRateLimitSection
        effective={apiEffective}
        errors={errorSection === API_RATE_LIMIT_SAVED_VALUE ? errors : null}
        savedJustNow={savedSection === API_RATE_LIMIT_SAVED_VALUE}
        isSubmitting={isSubmittingApi}
      />

      <BatchRateLimitSection
        effective={batchEffective}
        errors={errorSection === BATCH_RATE_LIMIT_SAVED_VALUE ? errors : null}
        savedJustNow={savedSection === BATCH_RATE_LIMIT_SAVED_VALUE}
        isSubmitting={isSubmittingBatch}
      />

      <BufferRateLimitSection
        effective={bufferEffective}
        errors={errorSection === BUFFER_RATE_LIMIT_SAVED_VALUE ? errors : null}
        savedJustNow={savedSection === BUFFER_RATE_LIMIT_SAVED_VALUE}
        isSubmitting={isSubmittingBuffer}
      />

      <MaxProjectsSection
        maximumProjectCount={org.maximumProjectCount}
        errors={errorSection === MAX_PROJECTS_SAVED_VALUE ? errors : null}
        savedJustNow={savedSection === MAX_PROJECTS_SAVED_VALUE}
        isSubmitting={isSubmittingMaxProjects}
      />

      <AllowedRegionsSection
        projects={allowedRegionsProjects}
        errors={errorSection === ALLOWED_REGIONS_SAVED_VALUE ? errors : null}
        savedJustNow={savedSection === ALLOWED_REGIONS_SAVED_VALUE}
        isSubmitting={isSubmittingAllowedRegions}
      />

      <WebhookLimitsSection
        limits={webhookLimits.limits}
        overrides={webhookLimits.overrides}
        errors={errorSection === WEBHOOK_LIMITS_SAVED_VALUE ? errors : null}
        savedJustNow={savedSection === WEBHOOK_LIMITS_SAVED_VALUE}
        isSubmitting={isSubmittingWebhookLimits}
      />
    </div>
  );
}
