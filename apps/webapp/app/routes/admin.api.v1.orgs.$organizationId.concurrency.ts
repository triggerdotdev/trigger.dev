import { withAdminApi } from "~/services/adminApi.server";
import type { ActionFunctionArgs } from "@remix-run/server-runtime";
import { json } from "@remix-run/server-runtime";
import { z } from "zod";
import { prisma } from "~/db.server";
import { requireBillingServiceRequest } from "~/services/billingServiceAuth.server";
import { controlPlaneResolver } from "~/v3/runOpsMigration/controlPlaneResolver.server";
import { setOrgConcurrencyLimits } from "~/v3/services/orgPlanProvisioning.server";
import { enqueueOrgProvisioningJob } from "~/v3/services/orgProvisioningJobs.server";

const ParamsSchema = z.object({
  organizationId: z.string(),
});

const RequestBodySchema = z.object({
  organization: z.number().optional(),
  development: z.number().optional(),
  staging: z.number().optional(),
  production: z.number().optional(),
  allocations: z
    .object({
      previous: z.object({ staging: z.number(), production: z.number() }),
      // Absent: keep every allocation, however much it is.
      purchased: z.number().optional(),
    })
    .optional(),
});

async function handleAction({ request, params }: ActionFunctionArgs) {
  await requireBillingServiceRequest(request);

  const { organizationId } = ParamsSchema.parse(params);

  const rawBody = await request.json();
  const body = RequestBodySchema.parse(rawBody);

  if (!body.development && !body.staging && !body.production) {
    return json({ error: "At least one environment limit must be provided" }, { status: 400 });
  }

  await setOrgConcurrencyLimits(organizationId, body, prisma);

  controlPlaneResolver.invalidateOrganization(organizationId);

  await enqueueOrgProvisioningJob("org.pushConcurrencyLimits", organizationId);

  return json({ success: true, queued: true }, { status: 202 });
}

export const action = withAdminApi(handleAction);
