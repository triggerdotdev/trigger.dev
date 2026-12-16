import { countChatsWithUnreadWork } from "@internal/dashboard-agent-db";
import { Outlet, type ShouldRevalidateFunction, useLoaderData } from "@remix-run/react";
import { redirect, type LoaderFunctionArgs } from "@remix-run/server-runtime";
import { RouteErrorDisplay } from "~/components/ErrorDisplay";
import { DashboardAgent } from "~/components/dashboard-agent/DashboardAgent";
import { DocsPanel } from "~/components/DocsPanel";
import { prisma } from "~/db.server";
import { dashboardAgentDb } from "~/services/dashboardAgentDb.server";
import { docsOrigin } from "~/services/docsReader.server";
import { getSecurityNoticeBanner } from "~/services/securityNotices.server";
import { updateCurrentProjectEnvironmentId } from "~/services/dashboardPreferences.server";
import { logger } from "~/services/logger.server";
import {
  getImpersonatorUserId,
  hasAdminDisplayAccess,
  requireUser,
} from "~/services/session.server";
import { organizationContext } from "~/services/organizationContext.server";
import { tenantContext } from "~/services/tenantContext.server";
import { selectAccessibleEnvironment } from "~/utils/environmentAccess";
import { onlyDetailTabChanged } from "~/utils/detailTabRevalidation";
import { EnvironmentParamSchema, v3ProjectPath } from "~/utils/pathBuilder";
import { getPromotedDashboardAgentPrompt } from "~/components/dashboard-agent/suggested-prompts/promotedPrompt.server";
import { canAccessDashboardAgent } from "~/v3/canAccessDashboardAgent.server";
import { orgFlags } from "~/v3/featureFlags.server";

// A detail page tab switch: this loader doesn't read `?tab=`.
export const shouldRevalidate: ShouldRevalidateFunction = (args) =>
  onlyDetailTabChanged(args) ? false : args.defaultShouldRevalidate;

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const user = await requireUser(request);
  const { organizationSlug, projectParam, envParam } = EnvironmentParamSchema.parse(params);

  const project = await prisma.project.findFirst({
    where: {
      slug: projectParam,
      organization: {
        slug: organizationSlug,
        members: {
          some: {
            userId: user.id,
          },
        },
      },
      deletedAt: null,
    },
    select: {
      id: true,
      externalRef: true,
      organization: { select: { id: true, featureFlags: true } },
      environments: {
        where: { slug: envParam },
        select: {
          id: true,
          type: true,
          slug: true,
          orgMember: {
            select: {
              userId: true,
            },
          },
        },
      },
    },
  });

  if (!project) {
    logger.error("Project not found", { params, user });
    throw new Response("Project not Found", { status: 404, statusText: "Project not found" });
  }

  const environments = project.environments.filter((env) => env.slug === envParam);
  const environment = selectAccessibleEnvironment(environments, user.id);

  if (!environment) {
    return redirect(v3ProjectPath({ slug: organizationSlug }, { slug: projectParam }));
  }

  const environmentId = environment.id;
  const environmentType = environment.type;

  // userId is enriched higher up in `_app/route.tsx`; only stamp tenant fields here.
  tenantContext.enrich({
    orgId: project.organization.id,
    projectId: project.id,
    projectRef: project.externalRef,
    envId: environmentId,
    envType: environmentType,
  });
  organizationContext.enrich({
    organizationId: project.organization.id,
    environmentId,
    featureFlags: orgFlags(project.organization),
  });

  await updateCurrentProjectEnvironmentId({ user: user, projectId: project.id, environmentId });

  const securityNoticeBannerPromise = getSecurityNoticeBanner({
    organizationId: project.organization.id,
    projectId: project.id,
    userId: user.id,
  });

  // Resolve dashboard-agent access here (single source of truth: global env,
  // admins and staff with ORG_ADMIN_UI in the org, then the global/per-org feature flag, default off) so
  // the launcher button is hidden when it's not enabled. The org's featureFlags
  // came from the membership-checked project query above, so we pass them in to
  // avoid a second org lookup.
  // Display-only, so it respects the "view as user" toggle: while that's on we
  // hide the launcher an impersonated-into user wouldn't have.
  const showAdminUi = hasAdminDisplayAccess(user);
  const hasDashboardAgentAccess = await canAccessDashboardAgent({
    userId: user.id,
    isAdmin: showAdminUi && user.admin,
    session: user.isViewingAsUser
      ? undefined
      : { request, user, organization: project.organization.id },
  });

  const dashboardAgentActingUserId = user.isImpersonating
    ? await getImpersonatorUserId(request)
    : undefined;
  const promotedDashboardAgentPrompt = hasDashboardAgentAccess
    ? await getPromotedDashboardAgentPrompt({
        orgFeatureFlags: (orgFlags(project.organization) as Record<string, unknown>) ?? {},
      })
    : null;

  // One narrow read per page load, so the unread dot reaches a browser that has never opened
  // the panel.
  let dashboardAgentUnreadWork = 0;
  if (hasDashboardAgentAccess) {
    try {
      dashboardAgentUnreadWork = await countChatsWithUnreadWork(dashboardAgentDb, {
        organizationId: project.organization.id,
        userId: user.id,
        actingUserId: dashboardAgentActingUserId,
      });
    } catch (error) {
      // The dashboard must load even when the agent's store doesn't answer.
      logger.error("Failed to read dashboard agent unread work", { error, organizationSlug });
    }
  }

  return {
    ...project,
    securityNoticeBanner: await securityNoticeBannerPromise,
    hasDashboardAgentAccess,
    promotedDashboardAgentPrompt,
    dashboardAgentUnreadWork,
    docsOrigin: docsOrigin(),
  };
};

export default function Page() {
  const {
    hasDashboardAgentAccess,
    promotedDashboardAgentPrompt,
    dashboardAgentUnreadWork,
    docsOrigin,
  } = useLoaderData<typeof loader>();
  return (
    <DocsPanel docsOrigin={docsOrigin}>
      <DashboardAgent
        hasAccess={hasDashboardAgentAccess}
        promotedPrompt={promotedDashboardAgentPrompt ?? undefined}
        initialUnreadWork={dashboardAgentUnreadWork}
      >
        <Outlet />
      </DashboardAgent>
    </DocsPanel>
  );
}

// Caught here (inside the project SideMenu's Outlet) rather than at the project
// layout, so a permission denial or error on any env-scoped page renders in the
// content pane with the SideMenu intact. RouteErrorDisplay renders the
// permission panel for a 403 and the generic error otherwise.
export function ErrorBoundary() {
  return <RouteErrorDisplay />;
}
