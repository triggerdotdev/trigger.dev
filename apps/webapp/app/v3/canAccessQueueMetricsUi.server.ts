import { env } from "~/env.server";
import { getImpersonationState } from "~/services/impersonation.server";
import { resolveQueueMetricsUiAccess } from "~/utils/queueMetricsUiAccess";

// The Queue Metrics dashboard UI is shown wherever queue metrics are emitted.
export async function canAccessQueueMetricsUi(options: {
  request: Request;
  userId: string;
  organizationSlug: string;
}): Promise<boolean> {
  const flagEnabled = env.QUEUE_METRICS_EMIT_ENABLED === "1";

  const { isImpersonating, isViewingAsUser } = flagEnabled
    ? { isImpersonating: false, isViewingAsUser: false }
    : await getImpersonationState(options.request, options.userId);

  return resolveQueueMetricsUiAccess({ flagEnabled, isImpersonating, isViewingAsUser });
}
