import { json } from "@remix-run/node";
import { z } from "zod";
import { prisma } from "~/db.server";
import { resolveOrgIdFromProjectId } from "~/models/project.server";
import { redirectWithErrorMessage, redirectWithSuccessMessage } from "~/models/message.server";
import { getImpersonationState, getRawImpersonationId } from "~/services/impersonation.server";
import { dashboardAction } from "~/services/routeBuilders/dashboardBuilder";
import { sanitizeRedirectPath } from "~/utils";
import { parseWithZod } from "~/utils/conform";
import { DEPLOYMENT_REVIEW_DETAILS_MAX_LENGTH } from "~/utils/deploymentReview";
import { requestDeploymentReview, type DeploymentReviewResult } from "~/v3/deploymentReview.server";

const reviewRequestSchema = z.object({
  redirectUrl: z.string(),
  // The text box takes the max; a browser sends its line breaks as two characters each.
  details: z
    .string()
    .max(DEPLOYMENT_REVIEW_DETAILS_MAX_LENGTH * 2)
    .optional(),
});

const ParamSchema = z.object({
  projectId: z.string(),
  deploymentShortCode: z.string(),
});

const NOT_REVIEWABLE =
  "This deployment can't be reviewed from here. Contact support and provide the deployment ID.";

const TRY_AGAIN =
  "We couldn't send your request. Try again, or contact support and provide the deployment ID.";

const MESSAGES: Record<DeploymentReviewResult["kind"], { ok: boolean; message: string }> = {
  sent: { ok: true, message: "Review requested. We'll reply to you by email." },
  not_found: {
    ok: false,
    message: "Deployment either doesn't exist or you don't have permission to view it",
  },
  too_many_attempts: { ok: false, message: "Too many attempts. Try again in a minute." },
  impersonating: { ok: false, message: "Review requests can't be sent while impersonating." },
  not_reviewable: { ok: false, message: NOT_REVIEWABLE },
  not_paying: { ok: false, message: NOT_REVIEWABLE },
  already_requested: {
    ok: false,
    message:
      "A review of this deployment was already requested. If you don't hear from us by email, contact support and provide the deployment ID.",
  },
  organization_limit: {
    ok: false,
    message:
      "Your organization has sent several review requests today. Contact support and provide the deployment ID.",
  },
  unavailable: { ok: false, message: TRY_AGAIN },
  send_failed: { ok: false, message: TRY_AGAIN },
  send_unconfirmed: {
    ok: false,
    message:
      "We couldn't confirm your request was sent. If you don't hear from us by email, contact support and provide the deployment ID.",
  },
};

export const action = dashboardAction(
  {
    params: ParamSchema,
    context: async (params) => {
      const organizationId = await resolveOrgIdFromProjectId(params.projectId);
      return organizationId ? { organizationId, projectId: params.projectId } : {};
    },
    authorization: { action: "write", resource: { type: "deployments" } },
  },
  async ({ request, params, user }) => {
    const formData = await request.formData();
    const submission = parseWithZod(formData, { schema: reviewRequestSchema });

    if (submission.status !== "success") {
      return json(submission.reply());
    }

    // The session user the builder gives never says whether an admin is acting as them. The raw
    // cookie also counts, so an impersonation that ran out while this request ran still refuses.
    const { isImpersonating } = await getImpersonationState(request, user.id);
    const actingAsUser = (await getRawImpersonationId(request)) === user.id;
    const result = await requestDeploymentReview(prisma, {
      user: { ...user, isImpersonating: isImpersonating || actingAsUser },
      projectId: params.projectId,
      deploymentShortCode: params.deploymentShortCode,
      details: submission.value.details,
    });

    const { ok, message } = MESSAGES[result.kind];
    const redirectPath = sanitizeRedirectPath(submission.value.redirectUrl);
    return ok
      ? redirectWithSuccessMessage(redirectPath, request, message)
      : redirectWithErrorMessage(redirectPath, request, message);
  }
);
