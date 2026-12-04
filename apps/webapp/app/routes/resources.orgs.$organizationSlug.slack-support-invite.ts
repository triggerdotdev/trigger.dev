import { type ActionFunctionArgs } from "@remix-run/server-runtime";
import { prisma } from "~/db.server";
import { env } from "~/env.server";
import { redirectWithErrorMessage, redirectWithSuccessMessage } from "~/models/message.server";
import { logger } from "~/services/logger.server";
import { getCurrentPlan } from "~/services/platform.v3.server";
import { rbac } from "~/services/rbac.server";
import { canManageBillingLimits } from "~/services/routeBuilders/permissions.server";
import { requireUser } from "~/services/session.server";
import { sanitizeRedirectPath } from "~/utils";
import { OrganizationParamsSchema, organizationSettingsPath } from "~/utils/pathBuilder";
import { FEATURE_FLAG } from "~/v3/featureFlags";
import { makeFlag } from "~/v3/featureFlags.server";

/** Triggers the support invite task, which sends the clicker a Slack Connect invite to the org's shared channel. */
export async function action({ request, params }: ActionFunctionArgs) {
  const { organizationSlug } = OrganizationParamsSchema.parse(params);
  const user = await requireUser(request);
  const organization = await prisma.organization.findFirst({
    where: { slug: organizationSlug, members: { some: { userId: user.id } }, deletedAt: null },
  });
  if (!organization) throw new Response("Organization not found", { status: 404 });

  const formData = await request.formData();
  const redirectPath = sanitizeRedirectPath(
    String(formData.get("redirectPath") ?? organizationSettingsPath(organization))
  );

  const auth = await rbac.authenticateSession(request, {
    userId: user.id,
    organizationId: organization.id,
  });
  if (!auth.ok || !canManageBillingLimits(auth.ability)) {
    return redirectWithErrorMessage(
      redirectPath,
      request,
      "You don't have permission to request a Slack invite."
    );
  }

  const plan = await getCurrentPlan(organization.id);
  if (plan?.v3Subscription?.plan?.limits.support !== "slack") {
    return redirectWithErrorMessage(redirectPath, request, "Slack channels are included on Pro.");
  }

  const hasAccess = await makeFlag()({
    key: FEATURE_FLAG.hasSlackSupportAccess,
    defaultValue: false,
    overrides: (organization.featureFlags as Record<string, unknown>) ?? {},
  });
  const secretKey = env.SLACK_SUPPORT_INVITE_SECRET_KEY;
  if (!hasAccess || !secretKey) {
    return redirectWithErrorMessage(redirectPath, request, "Slack invites aren't available here.");
  }

  let alreadyRequested = false;
  try {
    const response = await fetch(
      `${env.API_ORIGIN ?? env.APP_ORIGIN}/api/v1/tasks/slack-support-invite/trigger`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${secretKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          payload: { orgId: organization.id, email: user.email },
          // One invite per address per hour, however often it's clicked. A changed email sends again.
          options: {
            idempotencyKey: `${organization.id}:${user.id}:${user.email}`,
            idempotencyKeyTTL: "1h",
          },
        }),
        signal: AbortSignal.timeout(10_000),
      }
    );
    if (!response.ok) throw new Error(`${response.status} ${await response.text()}`);
    // The trigger API returns the earlier run for a repeat within the hour; nothing new is sent.
    const body: unknown = await response.json();
    alreadyRequested =
      typeof body === "object" && body !== null && "isCached" in body && body.isCached === true;
  } catch (error) {
    if (error instanceof DOMException && error.name === "TimeoutError") {
      logger.warn("Slack support invite request timed out", { organizationId: organization.id });
      return redirectWithErrorMessage(
        redirectPath,
        request,
        "That took too long. Try again in a minute."
      );
    }
    logger.error("Slack support invite request failed", {
      organizationId: organization.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return redirectWithErrorMessage(
      redirectPath,
      request,
      "Couldn't send your invite. Try again, or tell us in Help & Feedback."
    );
  }

  return redirectWithSuccessMessage(
    redirectPath,
    request,
    alreadyRequested
      ? `You asked for an invite in the last hour. Look for an email from Slack at ${user.email}.`
      : `We're sending your invite. Look for an email from Slack at ${user.email}.`
  );
}
