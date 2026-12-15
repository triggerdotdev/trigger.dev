/** The longest "what are you building?" answer a review request takes. */
export const DEPLOYMENT_REVIEW_DETAILS_MAX_LENGTH = 1_000;

/** The query parameter that opens the review dialog on the deployment page. */
export const DEPLOYMENT_REVIEW_SEARCH_PARAM = "review";

/**
 * The page a refused deploy links to, by the deployment's friendly ID. It sends a signed-in member
 * of the deployment's org to the deployment page, with the review dialog open.
 */
export function deploymentReviewPath(deploymentFriendlyId: string): string {
  return `/deployments/${encodeURIComponent(deploymentFriendlyId)}/review`;
}

const REFUSED_REVIEW_LEAD =
  "This deployment could not be completed. If you think this is a mistake, request a review";

/** What a refused deploy of an org that pays says: a link to request a review. */
export function deploymentRefusedReviewMessage(reviewUrl: string): string {
  return `${REFUSED_REVIEW_LEAD}: ${reviewUrl}`;
}

/**
 * A refused deploy's message as the dashboard shows it: there the review link is a button, so the
 * message stops before it. Only that exact message changes; any other is returned as it is.
 */
export function withoutDeploymentReviewLink(message: string, deploymentFriendlyId: string): string {
  const lead = `${REFUSED_REVIEW_LEAD}: `;
  if (!message.startsWith(lead)) return message;
  const url = message.slice(lead.length);
  if (/\s/.test(url) || !url.endsWith(deploymentReviewPath(deploymentFriendlyId))) return message;
  return `${REFUSED_REVIEW_LEAD}.`;
}

/**
 * Whether a deployment offers a review: it failed with a refusal that links to the review page,
 * which a refusal only does for an org that billing said pays. The request itself checks again.
 */
export function offersDeploymentReview(deployment: {
  friendlyId: string;
  status: string;
  errorData?: { message?: unknown } | null;
}): boolean {
  const message = deployment.errorData?.message;
  return (
    deployment.status === "FAILED" &&
    typeof message === "string" &&
    withoutDeploymentReviewLink(message, deployment.friendlyId) !== message
  );
}
