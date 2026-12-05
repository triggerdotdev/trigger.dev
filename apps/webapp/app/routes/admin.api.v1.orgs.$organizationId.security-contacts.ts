import type { LoaderFunctionArgs } from "@remix-run/server-runtime";
import { json } from "@remix-run/server-runtime";
import { z } from "zod";
import { withAdminApi } from "~/services/adminApi.server";
import { requireBillingServiceRequest } from "~/services/billingServiceAuth.server";
import { securityContactEmails } from "~/services/securityContacts.server";

const ParamsSchema = z.object({ organizationId: z.string() });

/** Who to tell about a security problem in the organization, e.g. a leaked API key. */
async function handleLoader({ request, params }: LoaderFunctionArgs) {
  await requireBillingServiceRequest(request);

  const { organizationId } = ParamsSchema.parse(params);
  return json({ emails: await securityContactEmails(organizationId) });
}

export const loader = withAdminApi(handleLoader);
