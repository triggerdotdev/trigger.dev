import { Outlet, type ShouldRevalidateFunction, type UIMatch } from "@remix-run/react";
import type { LoaderFunctionArgs } from "@remix-run/server-runtime";
import { typedjson } from "remix-typedjson";
import { z } from "zod";
import { RouteErrorDisplay } from "~/components/ErrorDisplay";
import { prisma } from "~/db.server";
import { useOptionalOrganization } from "~/hooks/useOrganizations";
import { useTypedMatchesData } from "~/hooks/useTypedMatchData";
import { OrganizationsPresenter } from "~/presenters/OrganizationsPresenter.server";
import { RegionsPresenter, type Region } from "~/presenters/v3/RegionsPresenter.server";
import { isUsingAuditLogPlugin } from "~/services/auditLogs/auditLogs.server";
import { getCreditBalance } from "~/services/freeCreditBalance.server";
import { freeUsageFromBalance } from "~/services/freeCreditBalance";
import { getImpersonationId } from "~/services/impersonation.server";
import {
  getCachedUsage,
  getBillingLimit,
  getCurrentPlan,
  getEntitlement,
  getUnpaidInvoices,
  isBillingConfigured,
} from "~/services/platform.v3.server";
import { dashboardLimitsFromPlan } from "~/v3/services/metricDashboard.server";
import { rbac } from "~/services/rbac.server";
import { ssoController } from "~/services/sso.server";
import { isUsingCouponsPlugin } from "~/services/coupons.server";
import { canManageBillingLimits } from "~/services/routeBuilders/permissions.server";
import { requireUser } from "~/services/session.server";
import { hasOrgAdminAccess } from "~/services/staffAccessRoute.server";
import { telemetry } from "~/services/telemetry.server";
import { organizationPath } from "~/utils/pathBuilder";
import {
  gatePlanTypeFromPlan,
  resolveCardVerificationGate,
} from "~/v3/cardVerificationGate.server";
import { isEnvironmentPauseResumeFormSubmission } from "../_app.orgs.$organizationSlug.projects.$projectParam.env.$envParam.concurrency/environmentPauseResume";
import { isBillingLimitSettingsFormSubmission } from "../_app.orgs.$organizationSlug.settings.billing-limits/billingLimitsRevalidation";

const ParamsSchema = z.object({
  organizationSlug: z.string(),
  projectParam: z.string().optional(),
  envParam: z.string().optional(),
});

export function useCurrentPlan(matches?: UIMatch[]) {
  const data = useTypedMatchesData<typeof loader>({
    id: "routes/_app.orgs.$organizationSlug",
    matches,
  });

  return data?.currentPlan;
}

/** Whether the optional RBAC plugin is installed (gates the Roles UI). */
export function useIsUsingRbacPlugin(matches?: UIMatch[]) {
  const data = useTypedMatchesData<typeof loader>({
    id: "routes/_app.orgs.$organizationSlug",
    matches,
  });

  return data?.isUsingRbacPlugin ?? false;
}

/** Whether the optional coupons plugin is installed (gates promo code fields, links and pages). */
export function useIsUsingCouponsPlugin(matches?: UIMatch[]) {
  const data = useTypedMatchesData<typeof loader>({
    id: "routes/_app.orgs.$organizationSlug",
    matches,
  });

  return data?.isUsingCouponsPlugin ?? false;
}

/** Whether the audit log plugin is installed (gates links to the audit log). */
export function useIsUsingAuditLogPlugin(matches?: UIMatch[]) {
  const data = useTypedMatchesData<typeof loader>({
    id: "routes/_app.orgs.$organizationSlug",
    matches,
  });

  return data?.isUsingAuditLogPlugin ?? false;
}

/** Whether the optional SSO plugin is installed (gates the SSO UI). */
export function useIsUsingSsoPlugin(matches?: UIMatch[]) {
  const data = useTypedMatchesData<typeof loader>({
    id: "routes/_app.orgs.$organizationSlug",
    matches,
  });

  return data?.isUsingSsoPlugin ?? false;
}

export const shouldRevalidate: ShouldRevalidateFunction = (params) => {
  const { currentParams, nextParams } = params;

  const current = ParamsSchema.safeParse(currentParams);
  const next = ParamsSchema.safeParse(nextParams);

  if (current.success && next.success) {
    if (current.data.organizationSlug !== next.data.organizationSlug) {
      return true;
    }
    if (current.data.projectParam !== next.data.projectParam) {
      return true;
    }
    if (current.data.envParam !== next.data.envParam) {
      return true;
    }
  }

  // Invalidate if the environment has been paused or resumed
  if (isEnvironmentPauseResumeFormSubmission(params.formMethod, params.formData)) {
    return true;
  }

  if (isBillingLimitSettingsFormSubmission(params.formMethod, params.formData)) {
    return true;
  }

  // A refused dashboard create means the dashboard count on the page is stale
  if (params.formMethod === "POST" && params.formAction?.endsWith("/dashboards/create")) {
    return true;
  }

  // This prevents revalidation when there are search params changes
  // IMPORTANT: If the loader function depends on search params, this should be updated
  return params.currentUrl.pathname !== params.nextUrl.pathname;
};

// IMPORTANT: Make sure to update shouldRevalidate if this loader depends on search params
export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const user = await requireUser(request);
  const impersonationId = await getImpersonationId(request);

  const { organizationSlug, projectParam, envParam } = ParamsSchema.parse(params);

  const orgsPresenter = new OrganizationsPresenter();
  const { organizations, organization, project, environment } = await orgsPresenter.call({
    user,
    request,
    organizationSlug,
    projectSlug: projectParam,
    environmentSlug: envParam,
  });

  telemetry.organization.identify({ organization });
  telemetry.project.identify({ project });

  //1st day of the month
  const firstDayOfMonth = new Date();
  firstDayOfMonth.setUTCDate(1);
  firstDayOfMonth.setUTCHours(0, 0, 0, 0);

  // Using the 1st day of next month means we get the usage for the current month
  // and the cache key for getCachedUsage is stable over the month
  const firstDayOfNextMonth = new Date();
  firstDayOfNextMonth.setUTCDate(1);
  firstDayOfNextMonth.setUTCHours(0, 0, 0, 0);
  firstDayOfNextMonth.setUTCMonth(firstDayOfNextMonth.getUTCMonth() + 1);

  const shouldLoadRegions = !!projectParam && !!environment && environment.type !== "DEVELOPMENT";

  const planRead = getCurrentPlan(organization.id);
  const [
    sessionAuth,
    plan,
    usage,
    billingLimit,
    customDashboards,
    regions,
    isUsingRbacPlugin,
    isUsingSsoPlugin,
    usingCouponsPlugin,
    usingAuditLogPlugin,
    unpaidInvoices,
    freeCredit,
    orgAdminAccess,
  ] = await Promise.all([
    rbac
      .authenticateSession(request, {
        userId: user.id,
        organizationId: organization.id,
      })
      .catch(() => ({ ok: false as const, reason: "unauthorized" as const })),
    planRead,
    getCachedUsage(organization.id, { from: firstDayOfMonth, to: firstDayOfNextMonth }),
    getBillingLimit(organization.id),
    prisma.metricsDashboard.findMany({
      where: { organizationId: organization.id },
      select: {
        friendlyId: true,
        title: true,
        layout: true,
      },
      orderBy: { createdAt: "desc" },
    }),
    shouldLoadRegions
      ? new RegionsPresenter()
          .call({ userId: user.id, projectSlug: projectParam! })
          .then(({ regions }) => regions)
          .catch(() => [] as Region[])
      : Promise.resolve([] as Region[]),
    // Resolve which optional plugins (RBAC, SSO) are installed so the side menu can gate their
    // items. Both calls are cheap and cached.
    rbac.isUsingPlugin().catch(() => false),
    ssoController.isUsingPlugin().catch(() => false),
    isUsingCouponsPlugin(),
    isUsingAuditLogPlugin(),
    getUnpaidInvoices(organization.id),
    planRead.then((current) =>
      current?.v3Subscription && !current.v3Subscription.isPaying
        ? Promise.all([
            getCreditBalance(organization.id),
            getEntitlement(organization.id),
            prisma.organization.findFirst({
              where: { id: organization.id },
              select: { runsEnabled: true },
            }),
          ])
        : undefined
    ),
    // Asked once here for the whole page; a customer makes no plugin call.
    hasOrgAdminAccess(request, user, organization.id),
  ]);
  const userCanManageBillingLimits = sessionAuth.ok
    ? canManageBillingLimits(sessionAuth.ability)
    : false;
  // The card step needs the same permission.
  const userCanManageBilling = sessionAuth.ok
    ? sessionAuth.ability.can("manage", { type: "billing" })
    : false;

  // Replaces the billing-limit prompt for a gated Free org on every page. The gate reads billing
  // only for Free orgs in its cohort, and "unknown" keeps the banner hidden.
  const deploysAwaitCardVerification =
    (await resolveCardVerificationGate(organization.id, {
      planType: async () => gatePlanTypeFromPlan(plan),
    }).catch(() => "unknown" as const)) === "gated";

  let hasExceededFreeTier = false;
  let usagePercentage = 0;
  if (plan?.v3Subscription && !plan.v3Subscription.isPaying && plan.v3Subscription.plan && usage) {
    hasExceededFreeTier = usage.cents > plan.v3Subscription.plan.limits.includedUsage;
    usagePercentage = usage.cents / plan.v3Subscription.plan.limits.includedUsage;
  }
  const metronome = freeUsageFromBalance(freeCredit?.[0], {
    runAccessDenied: freeCredit?.[1]?.hasAccess === false,
    runsDisabled: freeCredit?.[2]?.runsEnabled === false,
  });
  if (metronome) {
    hasExceededFreeTier = metronome.hasExceededFreeTier;
    usagePercentage = metronome.usagePercentage;
  }

  const { dashboards: dashboardLimit, widgetsPerDashboard: widgetLimitPerDashboard } =
    dashboardLimitsFromPlan(plan, isBillingConfigured());

  // Compute widget counts per dashboard from layout JSON
  const customDashboardsWithWidgetCount = customDashboards.map((d) => {
    let widgetCount = 0;
    try {
      const layout = JSON.parse(String(d.layout)) as Record<string, unknown>;
      const widgets = layout.widgets;
      if (widgets && typeof widgets === "object") {
        widgetCount = Object.keys(widgets as Record<string, unknown>).length;
      }
    } catch {
      // ignore parse errors
    }
    return {
      friendlyId: d.friendlyId,
      title: d.title,
      widgetCount,
    };
  });

  return typedjson({
    organizations,
    organization,
    project,
    environment,
    regions,
    isImpersonating: !!impersonationId,
    currentPlan: { ...plan, v3Usage: { ...usage, hasExceededFreeTier, usagePercentage } },
    billingLimit,
    deploysAwaitCardVerification,
    unpaidInvoices,
    customDashboards: customDashboardsWithWidgetCount,
    dashboardLimits: {
      used: customDashboards.length,
      limit: dashboardLimit,
    },
    widgetLimitPerDashboard,
    canManageBillingLimits: userCanManageBillingLimits,
    canManageBilling: userCanManageBilling,
    isUsingRbacPlugin,
    isUsingSsoPlugin,
    isUsingCouponsPlugin: usingCouponsPlugin,
    isUsingAuditLogPlugin: usingAuditLogPlugin,
    // Admin-only views in this org (`useHasAdminAccess`), before the "view as user" toggle.
    hasOrgAdminAccess: orgAdminAccess,
  });
};

export default function Organization() {
  return <Outlet />;
}

export function ErrorBoundary() {
  const org = useOptionalOrganization();
  return org ? (
    <RouteErrorDisplay button={{ title: org.title, to: organizationPath(org) }} />
  ) : (
    <RouteErrorDisplay button={{ title: "Go to homepage", to: "/" }} />
  );
}
